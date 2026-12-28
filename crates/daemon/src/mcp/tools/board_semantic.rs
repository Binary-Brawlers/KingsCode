//! Bounded semantic extraction, diffing, spec validation, and fallback scene generation
//! for KingsCode's MCP board tools (`board_read`, `board_create`, `board_update`).
//!
//! Full Excalidraw layout/font metrics live in the frontend (`convertToExcalidrawElements`).
//! Here we produce clean, valid, non-overlapping minimal fallback Excalidraw elements so
//! headless reads and exports work immediately even before a client opens the board.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map, Value, json};

pub const MAX_SPEC_NODES: usize = 120;
pub const MAX_SPEC_EDGES: usize = 240;
pub const MAX_SPEC_NOTES: usize = 60;
pub const MAX_SPEC_GROUPS: usize = 30;
pub const MAX_RAW_ELEMENTS: usize = 2_000;
const MAX_LABEL_CHARS: usize = 200;

fn clean_text(raw: &str) -> String {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed.chars().take(MAX_LABEL_CHARS).collect()
}

pub fn sanitize_board_link(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2_048 {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("kingscode://") {
        let rest = match trimmed.get(12..) {
            Some(r) => r,
            None => return None,
        };
        let path_part = match rest.split(['?', '#']).next() {
            Some(p) => p,
            None => "",
        };
        if path_part.contains("..")
            || path_part.to_ascii_lowercase().contains("%2e%2e")
            || path_part.contains('\0')
        {
            return None;
        }
        if lower.starts_with("kingscode://file/")
            || lower.starts_with("kingscode://thread/")
            || lower.starts_with("kingscode://issue/")
            || lower.starts_with("kingscode://pr/")
        {
            return Some(trimmed.to_string());
        }
        return None;
    }
    if lower.starts_with("https://") || lower.starts_with("http://") {
        return Some(trimmed.to_string());
    }
    None
}

/// Validates and normalizes a raw Excalidraw elements array, stripping embeddables/iframes
/// and unsafe links.
pub fn sanitize_raw_elements(elements: &[Value]) -> Result<Vec<Value>, String> {
    if elements.len() > MAX_RAW_ELEMENTS {
        return Err(format!(
            "`elements` exceeds the maximum of {MAX_RAW_ELEMENTS} items"
        ));
    }
    let mut out = Vec::with_capacity(elements.len());
    for item in elements {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let Some(id) = obj.get("id").and_then(Value::as_str) else {
            continue;
        };
        let Some(el_type) = obj.get("type").and_then(Value::as_str) else {
            continue;
        };
        if id.is_empty() || id.len() > 128 || el_type == "embeddable" || el_type == "iframe" {
            continue;
        }
        let x_ok = obj
            .get("x")
            .and_then(Value::as_f64)
            .is_some_and(|n| n.is_finite() && n.abs() <= 1_000_000.0);
        let y_ok = obj
            .get("y")
            .and_then(Value::as_f64)
            .is_some_and(|n| n.is_finite() && n.abs() <= 1_000_000.0);
        // The canvas drops anything larger, so it must not be reported as drawn.
        let size_ok = ["width", "height"].iter().all(|key| match obj.get(*key) {
            Some(value) => value
                .as_f64()
                .is_some_and(|n| n.is_finite() && n.abs() <= 100_000.0),
            None => true,
        });
        if !x_ok || !y_ok || !size_ok {
            continue;
        }
        let mut cloned = obj.clone();
        if let Some(link_val) = obj.get("link") {
            match link_val.as_str().and_then(sanitize_board_link) {
                Some(safe) => {
                    cloned.insert("link".to_string(), Value::String(safe));
                }
                None => {
                    cloned.insert("link".to_string(), Value::Null);
                }
            }
        }
        out.push(Value::Object(cloned));
    }
    Ok(out)
}

/// Takes `requested` when it is free and short enough, or the first free `{prefix}_{n}`. Element
/// ids share one namespace across nodes, edges and notes.
fn claim_id(used: &mut BTreeSet<String>, requested: Option<&str>, prefix: &str) -> String {
    if let Some(id) = requested.map(str::trim)
        && !id.is_empty()
        && id.len() <= 64
        && used.insert(id.to_string())
    {
        return id.to_string();
    }
    let mut n: usize = 0;
    loop {
        let id = format!("{prefix}_{n}");
        if used.insert(id.clone()) {
            return id;
        }
        n += 1;
    }
}

/// Validates a constrained diagram spec (`nodes`, `edges`, `notes`, `groups`, `layout`) and
/// produces a normalized spec JSON object plus a minimal valid fallback Excalidraw scene JSON.
pub fn normalize_and_build_spec_scene(spec: &Value) -> Result<(Value, Value, usize), String> {
    let Some(obj) = spec.as_object() else {
        return Err("`spec` must be an object".to_string());
    };
    let layout = match obj.get("layout").and_then(Value::as_str) {
        Some("LR") => "LR",
        Some("grid") => "grid",
        _ => "TB",
    };

    let raw_nodes = match obj.get("nodes").and_then(Value::as_array) {
        Some(arr) if !arr.is_empty() => arr,
        Some(_) => return Err("`spec.nodes` must contain at least one node".to_string()),
        None => return Err("`spec.nodes` is required and must be an array".to_string()),
    };
    if raw_nodes.len() > MAX_SPEC_NODES {
        return Err(format!("`spec.nodes` exceeds {MAX_SPEC_NODES} nodes"));
    }

    let mut clean_nodes = Vec::with_capacity(raw_nodes.len());
    let mut node_ids = BTreeSet::new();
    for item in raw_nodes {
        let Some(n) = item.as_object() else {
            return Err("each item in `spec.nodes` must be an object".to_string());
        };
        let Some(id) = n.get("id").and_then(Value::as_str).map(str::trim) else {
            return Err("each node requires a string `id`".to_string());
        };
        let Some(label_raw) = n.get("label").and_then(Value::as_str) else {
            return Err(format!("node `{id}` requires a string `label`"));
        };
        if id.is_empty() || id.len() > 64 {
            return Err("node `id` must be 1..=64 characters".to_string());
        }
        let label = clean_text(label_raw);
        if label.is_empty() {
            return Err(format!("node `{id}` requires a non-empty `label`"));
        }
        if !node_ids.insert(id.to_string()) {
            continue;
        }
        let shape = match n.get("shape").and_then(Value::as_str) {
            Some("ellipse") => "ellipse",
            Some("diamond") => "diamond",
            _ => "rectangle",
        };
        let mut entry = Map::new();
        entry.insert("id".to_string(), json!(id));
        entry.insert("label".to_string(), json!(label));
        entry.insert("shape".to_string(), json!(shape));
        if let Some(group) = n.get("group").and_then(Value::as_str).map(str::trim)
            && !group.is_empty()
            && group.len() <= 64
        {
            entry.insert("group".to_string(), json!(group));
        }
        if let Some(color) = n.get("color").and_then(Value::as_str).map(str::trim)
            && !color.is_empty()
            && color.len() <= 32
        {
            entry.insert("color".to_string(), json!(color));
        }
        if let Some(link) = n
            .get("link")
            .and_then(Value::as_str)
            .and_then(sanitize_board_link)
        {
            entry.insert("link".to_string(), json!(link));
        }
        clean_nodes.push(Value::Object(entry));
    }

    let mut used_ids = node_ids.clone();
    let mut clean_edges = Vec::new();
    if let Some(raw_edges) = obj.get("edges").and_then(Value::as_array) {
        if raw_edges.len() > MAX_SPEC_EDGES {
            return Err(format!("`spec.edges` exceeds {MAX_SPEC_EDGES} edges"));
        }
        for item in raw_edges {
            let Some(e) = item.as_object() else {
                continue;
            };
            let Some(from) = e.get("from").and_then(Value::as_str).map(str::trim) else {
                continue;
            };
            let Some(to) = e.get("to").and_then(Value::as_str).map(str::trim) else {
                continue;
            };
            if !node_ids.contains(from) || !node_ids.contains(to) {
                continue;
            }
            let mut entry = Map::new();
            let id = claim_id(&mut used_ids, e.get("id").and_then(Value::as_str), "edge");
            entry.insert("id".to_string(), json!(id));
            entry.insert("from".to_string(), json!(from));
            entry.insert("to".to_string(), json!(to));
            if let Some(label) = e.get("label").and_then(Value::as_str) {
                let cleaned = clean_text(label);
                if !cleaned.is_empty() {
                    entry.insert("label".to_string(), json!(cleaned));
                }
            }
            let style = match e.get("style").and_then(Value::as_str) {
                Some("dashed") => "dashed",
                Some("dotted") => "dotted",
                _ => "solid",
            };
            entry.insert("style".to_string(), json!(style));
            clean_edges.push(Value::Object(entry));
        }
    }

    let mut clean_notes = Vec::new();
    if let Some(raw_notes) = obj.get("notes").and_then(Value::as_array) {
        if raw_notes.len() > MAX_SPEC_NOTES {
            return Err(format!("`spec.notes` exceeds {MAX_SPEC_NOTES} notes"));
        }
        for item in raw_notes {
            let Some(note) = item.as_object() else {
                continue;
            };
            let Some(text_raw) = note.get("text").and_then(Value::as_str) else {
                continue;
            };
            let text = clean_text(text_raw);
            if text.is_empty() {
                continue;
            }
            let mut entry = Map::new();
            let id = claim_id(&mut used_ids, note.get("id").and_then(Value::as_str), "note");
            entry.insert("id".to_string(), json!(id));
            entry.insert("text".to_string(), json!(text));
            if let Some(near) = note.get("near").and_then(Value::as_str).map(str::trim)
                && node_ids.contains(near)
            {
                entry.insert("near".to_string(), json!(near));
            }
            if let Some(color) = note.get("color").and_then(Value::as_str).map(str::trim)
                && !color.is_empty()
                && color.len() <= 32
            {
                entry.insert("color".to_string(), json!(color));
            }
            clean_notes.push(Value::Object(entry));
        }
    }

    let mut clean_groups = Vec::new();
    if let Some(raw_groups) = obj.get("groups").and_then(Value::as_array) {
        if raw_groups.len() > MAX_SPEC_GROUPS {
            return Err(format!("`spec.groups` exceeds {MAX_SPEC_GROUPS} groups"));
        }
        for item in raw_groups {
            let Some(g) = item.as_object() else {
                continue;
            };
            let Some(id) = g.get("id").and_then(Value::as_str).map(str::trim) else {
                continue;
            };
            let Some(label_raw) = g.get("label").and_then(Value::as_str) else {
                continue;
            };
            let label = clean_text(label_raw);
            if id.is_empty() || id.len() > 64 || label.is_empty() {
                continue;
            }
            clean_groups.push(json!({ "id": id, "label": label }));
        }
    }

    let normalized_spec = json!({
        "kind": "diagram_spec",
        "layout": layout,
        "nodes": clean_nodes,
        "edges": clean_edges,
        "notes": clean_notes,
        "groups": clean_groups,
    });

    let fallback_scene = build_minimal_fallback_scene(&normalized_spec);
    let element_count = fallback_scene
        .get("elements")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);

    Ok((normalized_spec, fallback_scene, element_count))
}

/// Applies a semantic patch (`addNodes`, `updateNodes`, `removeIds`, `addEdges`, `addNotes`)
/// onto an existing normalized diagram spec.
pub fn apply_patch_to_spec(existing_spec: &Value, patch: &Value) -> Result<Value, String> {
    let Some(spec_obj) = existing_spec.as_object() else {
        return Err("existing board spec is not an object".to_string());
    };
    let Some(patch_obj) = patch.as_object() else {
        return Err("`patch` must be an object".to_string());
    };

    let mut remove_ids = BTreeSet::new();
    if let Some(arr) = patch_obj.get("removeIds").and_then(Value::as_array) {
        for item in arr {
            if let Some(id) = item.as_str() {
                remove_ids.insert(id.to_string());
            }
        }
    }

    let mut nodes: Vec<Value> = match spec_obj.get("nodes").and_then(Value::as_array) {
        Some(arr) => arr
            .iter()
            .filter(|n| {
                n.get("id")
                    .and_then(Value::as_str)
                    .is_none_or(|id| !remove_ids.contains(id))
            })
            .cloned()
            .collect(),
        None => Vec::new(),
    };

    if let Some(updates) = patch_obj.get("updateNodes").and_then(Value::as_array) {
        for upd in updates {
            let Some(upd_obj) = upd.as_object() else {
                continue;
            };
            let Some(target_id) = upd_obj.get("id").and_then(Value::as_str) else {
                continue;
            };
            for node in &mut nodes {
                if node.get("id").and_then(Value::as_str) == Some(target_id)
                    && let Some(node_obj) = node.as_object_mut()
                {
                    for field in ["label", "shape", "group", "color", "link"] {
                        if let Some(val) = upd_obj.get(field) {
                            if val.is_null() {
                                node_obj.remove(field);
                            } else {
                                node_obj.insert(field.to_string(), val.clone());
                            }
                        }
                    }
                }
            }
        }
    }

    if let Some(added) = patch_obj.get("addNodes").and_then(Value::as_array) {
        for item in added {
            if let Some(id) = item.get("id").and_then(Value::as_str)
                && !remove_ids.contains(id)
            {
                nodes.retain(|n| n.get("id").and_then(Value::as_str) != Some(id));
                nodes.push(item.clone());
            }
        }
    }

    let mut edges: Vec<Value> = match spec_obj.get("edges").and_then(Value::as_array) {
        Some(arr) => arr
            .iter()
            .filter(|e| {
                let id_ok = e
                    .get("id")
                    .and_then(Value::as_str)
                    .is_none_or(|id| !remove_ids.contains(id));
                let from_ok = e
                    .get("from")
                    .and_then(Value::as_str)
                    .is_some_and(|id| !remove_ids.contains(id));
                let to_ok = e
                    .get("to")
                    .and_then(Value::as_str)
                    .is_some_and(|id| !remove_ids.contains(id));
                id_ok && from_ok && to_ok
            })
            .cloned()
            .collect(),
        None => Vec::new(),
    };
    if let Some(added) = patch_obj.get("addEdges").and_then(Value::as_array) {
        edges.extend(added.iter().cloned());
    }

    let mut notes: Vec<Value> = match spec_obj.get("notes").and_then(Value::as_array) {
        Some(arr) => arr
            .iter()
            .filter(|n| {
                n.get("id")
                    .and_then(Value::as_str)
                    .is_none_or(|id| !remove_ids.contains(id))
            })
            .cloned()
            .collect(),
        None => Vec::new(),
    };
    if let Some(added) = patch_obj.get("addNotes").and_then(Value::as_array) {
        notes.extend(added.iter().cloned());
    }

    let groups: Vec<Value> = match spec_obj.get("groups").and_then(Value::as_array) {
        Some(arr) => arr
            .iter()
            .filter(|g| {
                g.get("id")
                    .and_then(Value::as_str)
                    .is_none_or(|id| !remove_ids.contains(id))
            })
            .cloned()
            .collect(),
        None => Vec::new(),
    };

    let layout_val = match spec_obj.get("layout") {
        Some(v) => v.clone(),
        None => json!("TB"),
    };
    Ok(json!({
        "layout": layout_val,
        "nodes": nodes,
        "edges": edges,
        "notes": notes,
        "groups": groups,
    }))
}

const SHAPE_WIDTH: f64 = 200.0;
const SHAPE_HEIGHT: f64 = 80.0;
const ARROW_GAP: f64 = 4.0;

/// `x`, `y`, `width`, `height`.
type Rect = (f64, f64, f64, f64);

/// Fill and stroke for a spec color; mirrors `COLOR_FILL_PALETTE` in `packages/shared/src/excalidraw.ts`.
fn node_colors(color: Option<&str>) -> (String, String) {
    let named = |bg: &str, stroke: &str| (bg.to_string(), stroke.to_string());
    let Some(raw) = color else {
        return named("#a5d8ff", "#1971c2");
    };
    match raw.to_ascii_lowercase().as_str() {
        "green" => named("#b2f2bb", "#2f9e44"),
        "yellow" => named("#ffec99", "#f08c00"),
        "orange" => named("#ffd8a8", "#e8590c"),
        "red" => named("#ffc9c9", "#e03131"),
        "purple" => named("#d0bfff", "#6741d9"),
        "gray" => named("#e9ecef", "#495057"),
        hex if hex.len() >= 4
            && hex.len() <= 9
            && hex.starts_with('#')
            && hex.chars().skip(1).all(|c| c.is_ascii_hexdigit()) =>
        {
            named(hex, "#1e1e1e")
        }
        _ => named("#a5d8ff", "#1971c2"),
    }
}

fn label_element(container_id: &str, rect: Rect, label: &str, font_size: i64) -> Value {
    let (x, y, w, h) = rect;
    json!({
        "id": format!("{container_id}_label"),
        "type": "text",
        "x": x + 16.0,
        "y": y + (h - 24.0) / 2.0,
        "width": (w - 32.0).max(1.0),
        "height": 24.0,
        "angle": 0,
        "strokeColor": "#1e1e1e",
        "backgroundColor": "transparent",
        "fillStyle": "solid",
        "strokeWidth": 1,
        "strokeStyle": "solid",
        "roughness": 1,
        "opacity": 100,
        "groupIds": [],
        "text": label,
        "originalText": label,
        "fontSize": font_size,
        "fontFamily": 5,
        "textAlign": "center",
        "verticalAlign": "middle",
        "containerId": container_id,
        "isDeleted": false,
    })
}

fn shape_elements(
    id: &str,
    shape: &str,
    rect: Rect,
    label: &str,
    color: Option<&str>,
    link: Option<&str>,
    note: bool,
) -> [Value; 2] {
    let (x, y, w, h) = rect;
    let (background, stroke) = node_colors(color);
    let custom_data = if note {
        json!({ "isNote": true })
    } else {
        json!({ "specNodeId": id })
    };
    [
        json!({
            "id": id,
            "type": shape,
            "x": x,
            "y": y,
            "width": w,
            "height": h,
            "angle": 0,
            "strokeColor": stroke,
            "backgroundColor": background,
            "fillStyle": "solid",
            "strokeWidth": 2,
            "strokeStyle": if note { "dashed" } else { "solid" },
            "roughness": 1,
            "opacity": 100,
            "groupIds": [],
            "roundness": if shape == "ellipse" { Value::Null } else { json!({ "type": 3 }) },
            "boundElements": [{ "id": format!("{id}_label"), "type": "text" }],
            "link": link,
            "isDeleted": false,
            "customData": custom_data,
        }),
        label_element(id, rect, label, if note { 15 } else { 18 }),
    ]
}

/// The point where the line from `rect`'s center toward (`tx`, `ty`) leaves the shape.
fn border_point(rect: Rect, tx: f64, ty: f64) -> (f64, f64) {
    let (x, y, w, h) = rect;
    let (cx, cy) = (x + w / 2.0, y + h / 2.0);
    let (dx, dy) = (tx - cx, ty - cy);
    let length = dx.hypot(dy);
    if length < 1.0 {
        return (cx, cy);
    }
    let along_x = if dx.abs() < f64::EPSILON { f64::INFINITY } else { (w / 2.0) / dx.abs() };
    let along_y = if dy.abs() < f64::EPSILON { f64::INFINITY } else { (h / 2.0) / dy.abs() };
    let t = (along_x.min(along_y) + ARROW_GAP / length).min(1.0);
    (cx + dx * t, cy + dy * t)
}

fn arrow_elements(
    id: &str,
    from: (&str, Rect),
    to: (&str, Rect),
    label: Option<&str>,
    style: &str,
) -> Vec<Value> {
    let (from_id, from_rect) = from;
    let (to_id, to_rect) = to;
    let center = |(x, y, w, h): Rect| (x + w / 2.0, y + h / 2.0);
    let (from_cx, from_cy) = center(from_rect);
    let (to_cx, to_cy) = center(to_rect);
    let (x, y, w, h) = from_rect;
    let (sx, sy, dx, dy, points) = if from_id == to_id {
        // A loop out of the right side.
        let drop = h * 0.4;
        let points = json!([[0, 0], [48, 0], [48, drop], [0, drop]]);
        (x + w, y + h * 0.3, 48.0, drop, points)
    } else {
        let (sx, sy) = border_point(from_rect, to_cx, to_cy);
        let (ex, ey) = border_point(to_rect, from_cx, from_cy);
        let (dx, dy) = (ex - sx, ey - sy);
        (sx, sy, dx, dy, json!([[0, 0], [dx, dy]]))
    };
    let bound = match label {
        Some(_) => json!([{ "id": format!("{id}_label"), "type": "text" }]),
        None => json!([]),
    };
    let mut out = vec![json!({
        "id": id,
        "type": "arrow",
        "x": sx,
        "y": sy,
        "width": dx.abs(),
        "height": dy.abs(),
        "points": points,
        "strokeColor": "#495057",
        "strokeStyle": style,
        "strokeWidth": 2,
        "endArrowhead": "arrow",
        "boundElements": bound,
        "startBinding": { "elementId": from_id, "focus": 0, "gap": ARROW_GAP },
        "endBinding": { "elementId": to_id, "focus": 0, "gap": ARROW_GAP },
        "isDeleted": false,
    })];
    if let Some(text) = label {
        let rect = (sx + dx / 2.0 - 60.0, sy + dy / 2.0 - 12.0, 120.0, 24.0);
        out.push(label_element(id, rect, text, 15));
    }
    out
}

fn element_id(element: &Value) -> Option<&str> {
    element.get("id").and_then(Value::as_str)
}

/// `{owner}_label`, numbered when the scene already uses it.
fn free_label_id(owner: &str, is_taken: impl Fn(&str) -> bool) -> String {
    let base = format!("{owner}_label");
    let mut id = base.clone();
    let mut n: usize = 1;
    while is_taken(&id) {
        id = format!("{base}_{n}");
        n += 1;
    }
    id
}

/// Adds the elements made for one shape or arrow, moving their label off an id already in use:
/// removing one of two elements with the same id would remove both.
fn push_with_label(
    elements: &mut Vec<Value>,
    owner: &str,
    added: impl IntoIterator<Item = Value>,
    reserved: &BTreeSet<String>,
) {
    let default_id = format!("{owner}_label");
    let label_id = free_label_id(owner, |id| {
        reserved.contains(id) || elements.iter().any(|el| element_id(el) == Some(id))
    });
    for mut element in added {
        if label_id != default_id
            && let Some(obj) = element.as_object_mut()
        {
            if obj.get("containerId").is_some() {
                obj.insert("id".to_string(), json!(label_id));
            } else if obj
                .get("boundElements")
                .and_then(Value::as_array)
                .is_some_and(|bound| !bound.is_empty())
            {
                // An unlabeled arrow has nothing bound to it.
                obj.insert(
                    "boundElements".to_string(),
                    json!([{ "id": label_id, "type": "text" }]),
                );
            }
        }
        elements.push(element);
    }
}

fn bump_version(element: &mut Map<String, Value>) {
    let version = match element.get("version").and_then(Value::as_i64) {
        Some(v) => v.saturating_add(1),
        None => 1,
    };
    element.insert("version".to_string(), json!(version));
}

fn add_bound_element(elements: &mut [Value], owner_id: &str, bound_id: &str, bound_type: &str) {
    for element in elements {
        if element_id(element) != Some(owner_id) {
            continue;
        }
        let Some(obj) = element.as_object_mut() else {
            continue;
        };
        let mut bound = match obj.get("boundElements").and_then(Value::as_array) {
            Some(arr) => arr.clone(),
            None => Vec::new(),
        };
        bound.push(json!({ "id": bound_id, "type": bound_type }));
        obj.insert("boundElements".to_string(), Value::Array(bound));
        bump_version(obj);
    }
}

fn element_rect(element: &Value) -> Option<Rect> {
    let number = |key: &str| element.get(key).and_then(Value::as_f64);
    match (number("x"), number("y"), number("width"), number("height")) {
        (Some(x), Some(y), Some(w), Some(h)) => Some((x, y, w, h)),
        _ => None,
    }
}

/// Builds a simple, valid fallback Excalidraw scene from a normalized diagram spec so headless
/// reads and `.excalidraw` exports work immediately before the frontend materializes rich bindings.
fn build_minimal_fallback_scene(normalized_spec: &Value) -> Value {
    let list = |key: &str| match normalized_spec.get(key).and_then(Value::as_array) {
        Some(arr) => arr.clone(),
        None => Vec::new(),
    };
    let text = |item: &Value, key: &str| item.get(key).and_then(Value::as_str).map(str::to_string);
    let horizontal = normalized_spec.get("layout").and_then(Value::as_str) == Some("LR");

    let reserved: BTreeSet<String> = ["nodes", "notes", "edges"]
        .into_iter()
        .flat_map(list)
        .filter_map(|item| text(&item, "id"))
        .collect();
    let mut elements = Vec::new();
    let mut rects: BTreeMap<String, Rect> = BTreeMap::new();
    for (idx, node) in list("nodes").iter().enumerate() {
        let (Some(id), Some(label)) = (text(node, "id"), text(node, "label")) else {
            continue;
        };
        let (col, row) = if horizontal { (idx, 0) } else { (idx % 3, idx / 3) };
        let rect = (
            80.0 + (col as f64) * 260.0,
            80.0 + (row as f64) * 150.0,
            SHAPE_WIDTH,
            SHAPE_HEIGHT,
        );
        rects.insert(id.clone(), rect);
        let shape = match text(node, "shape") {
            Some(v) => v,
            None => "rectangle".to_string(),
        };
        let added = shape_elements(
            &id,
            &shape,
            rect,
            &label,
            text(node, "color").as_deref(),
            text(node, "link").as_deref(),
            false,
        );
        push_with_label(&mut elements, &id, added, &reserved);
    }
    for (idx, note) in list("notes").iter().enumerate() {
        let (Some(id), Some(label)) = (text(note, "id"), text(note, "text")) else {
            continue;
        };
        let color = match text(note, "color") {
            Some(v) => v,
            None => "yellow".to_string(),
        };
        let rect = (80.0 + (idx as f64) * 260.0, -60.0, SHAPE_WIDTH, SHAPE_HEIGHT);
        let added = shape_elements(&id, "rectangle", rect, &label, Some(&color), None, true);
        push_with_label(&mut elements, &id, added, &reserved);
    }
    for edge in &list("edges") {
        let (Some(id), Some(from), Some(to)) =
            (text(edge, "id"), text(edge, "from"), text(edge, "to"))
        else {
            continue;
        };
        let (Some(&from_rect), Some(&to_rect)) = (rects.get(&from), rects.get(&to)) else {
            continue;
        };
        let style = match text(edge, "style") {
            Some(v) => v,
            None => "solid".to_string(),
        };
        let added = arrow_elements(
            &id,
            (&from, from_rect),
            (&to, to_rect),
            text(edge, "label").as_deref(),
            &style,
        );
        push_with_label(&mut elements, &id, added, &reserved);
        add_bound_element(&mut elements, &from, &id, "arrow");
        add_bound_element(&mut elements, &to, &id, "arrow");
    }

    json!({
        "type": "excalidraw",
        "version": 2,
        "source": "kingscode",
        "elements": elements,
        "appState": {
            "viewBackgroundColor": "#ffffff"
        },
        "files": {}
    })
}

/// Applies a semantic patch straight to a drawn scene, so the user's layout, arrows, notes and
/// freehand drawings stay as they are. Unknown ids are errors, never silent no-ops.
pub fn apply_patch_to_scene(scene: &Value, patch: &Value) -> Result<(Value, usize), String> {
    let Some(patch_obj) = patch.as_object() else {
        return Err("`patch` must be an object".to_string());
    };
    let list = |key: &str| match patch_obj.get(key).and_then(Value::as_array) {
        Some(arr) => arr.clone(),
        None => Vec::new(),
    };
    let text = |item: &Value, key: &str| {
        item.get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string)
    };
    let mut elements: Vec<Value> = match scene.get("elements").and_then(Value::as_array) {
        Some(arr) => arr
            .iter()
            .filter(|el| el.get("isDeleted").and_then(Value::as_bool) != Some(true))
            .cloned()
            .collect(),
        None => Vec::new(),
    };
    let has_id = |elements: &[Value], id: &str| elements.iter().any(|el| element_id(el) == Some(id));
    let unknown = |id: &str| format!("Board has no element with id `{id}`; board_read lists the ids.");

    let mut removed = BTreeSet::new();
    for item in list("removeIds") {
        if let Some(id) = item.as_str() {
            if !has_id(&elements, id) {
                return Err(unknown(id));
            }
            removed.insert(id.to_string());
        }
    }
    if !removed.is_empty() {
        // Arrows go with the shape they were attached to, then labels go with their owner.
        let refers_to_removed = |el: &Value, removed: &BTreeSet<String>, key: &str| {
            el.get(key)
                .and_then(|b| b.get("elementId"))
                .and_then(Value::as_str)
                .is_some_and(|id| removed.contains(id))
        };
        let arrows: Vec<String> = elements
            .iter()
            .filter(|el| {
                refers_to_removed(el, &removed, "startBinding")
                    || refers_to_removed(el, &removed, "endBinding")
            })
            .filter_map(|el| element_id(el).map(str::to_string))
            .collect();
        removed.extend(arrows);
        let labels: Vec<String> = elements
            .iter()
            .filter(|el| {
                el.get("containerId")
                    .and_then(Value::as_str)
                    .is_some_and(|id| removed.contains(id))
            })
            .filter_map(|el| element_id(el).map(str::to_string))
            .collect();
        removed.extend(labels);
        elements.retain(|el| element_id(el).is_none_or(|id| !removed.contains(id)));
        for element in &mut elements {
            let Some(obj) = element.as_object_mut() else {
                continue;
            };
            if let Some(bound) = obj.get_mut("boundElements").and_then(Value::as_array_mut) {
                bound.retain(|b| element_id(b).is_none_or(|id| !removed.contains(id)));
            }
            if obj
                .get("frameId")
                .and_then(Value::as_str)
                .is_some_and(|id| removed.contains(id))
            {
                obj.insert("frameId".to_string(), Value::Null);
            }
        }
    }

    for update in list("updateNodes") {
        let Some(id) = text(&update, "id") else {
            return Err("each item in `updateNodes` requires an `id`".to_string());
        };
        if !has_id(&elements, &id) {
            return Err(unknown(&id));
        }
        let label = text(&update, "label").map(|raw| clean_text(&raw));
        let mut missing_label_rect = None;
        if let Some(ref label) = label {
            let mut found = false;
            for element in &mut elements {
                let owns_text = element.get("type").and_then(Value::as_str) == Some("text")
                    && (element_id(element) == Some(&id)
                        || element.get("containerId").and_then(Value::as_str) == Some(&id));
                if owns_text && let Some(obj) = element.as_object_mut() {
                    obj.insert("text".to_string(), json!(label));
                    obj.insert("originalText".to_string(), json!(label));
                    bump_version(obj);
                    found = true;
                }
            }
            if !found {
                missing_label_rect = elements
                    .iter()
                    .find(|el| element_id(el) == Some(&id))
                    .and_then(element_rect);
            }
        }
        if let (Some(label), Some(rect)) = (label.as_ref(), missing_label_rect) {
            let label_id = free_label_id(&id, |taken| has_id(&elements, taken));
            let mut element = label_element(&id, rect, label, 18);
            if let Some(obj) = element.as_object_mut() {
                obj.insert("id".to_string(), json!(label_id));
            }
            elements.push(element);
            add_bound_element(&mut elements, &id, &label_id, "text");
        }
        for element in &mut elements {
            if element_id(element) != Some(&id) {
                continue;
            }
            let Some(obj) = element.as_object_mut() else {
                continue;
            };
            let is_shape = obj
                .get("type")
                .and_then(Value::as_str)
                .is_some_and(|t| matches!(t, "rectangle" | "ellipse" | "diamond"));
            if is_shape {
                if let Some(shape) = text(&update, "shape")
                    && matches!(shape.as_str(), "rectangle" | "ellipse" | "diamond")
                {
                    obj.insert("type".to_string(), json!(shape));
                }
                if let Some(color) = text(&update, "color") {
                    let (background, stroke) = node_colors(Some(&color));
                    obj.insert("backgroundColor".to_string(), json!(background));
                    obj.insert("strokeColor".to_string(), json!(stroke));
                }
            }
            if let Some(link) = update.get("link") {
                obj.insert(
                    "link".to_string(),
                    json!(link.as_str().and_then(sanitize_board_link)),
                );
            }
            bump_version(obj);
        }
    }

    // New shapes go in rows under everything already drawn.
    let mut left = f64::INFINITY;
    let mut bottom = f64::NEG_INFINITY;
    for rect in elements.iter().filter_map(element_rect) {
        left = left.min(rect.0);
        bottom = bottom.max(rect.1 + rect.3);
    }
    let (left, top) = if left.is_finite() && bottom.is_finite() {
        (left, bottom + 80.0)
    } else {
        (80.0, 80.0)
    };
    let nodes = list("addNodes");
    let notes = list("addNotes");
    if nodes.len() > MAX_SPEC_NODES || notes.len() > MAX_SPEC_NOTES {
        return Err(format!(
            "`patch` can add at most {MAX_SPEC_NODES} nodes and {MAX_SPEC_NOTES} notes"
        ));
    }
    let mut slot: usize = 0;
    for (items, note) in [(nodes, false), (notes, true)] {
        for item in items {
            let label = match text(&item, if note { "text" } else { "label" }) {
                Some(raw) => clean_text(&raw),
                None if note => return Err("each item in `addNotes` requires `text`".to_string()),
                None => return Err("each item in `addNodes` requires a `label`".to_string()),
            };
            let id = match text(&item, "id") {
                Some(id) => id,
                None if note => format!("note_{}", uuid::Uuid::new_v4().simple()),
                None => return Err("each item in `addNodes` requires an `id`".to_string()),
            };
            if id.len() > 64 {
                return Err("`id` must be 1..=64 characters".to_string());
            }
            if has_id(&elements, &id) {
                return Err(format!("Board already has an element with id `{id}`; use `updateNodes`."));
            }
            let shape = match text(&item, "shape").as_deref() {
                Some("ellipse") if !note => "ellipse",
                Some("diamond") if !note => "diamond",
                _ => "rectangle",
            };
            let color = match text(&item, "color") {
                Some(color) => Some(color),
                None if note => Some("yellow".to_string()),
                None => None,
            };
            let near = text(&item, "near").and_then(|near| {
                elements
                    .iter()
                    .find(|el| element_id(el) == Some(&near))
                    .and_then(element_rect)
            });
            let rect = match near {
                Some((x, y, w, _)) => (x + w + 28.0, y - 12.0, SHAPE_WIDTH, SHAPE_HEIGHT),
                None => {
                    let rect = (
                        left + ((slot % 3) as f64) * 260.0,
                        top + ((slot / 3) as f64) * 150.0,
                        SHAPE_WIDTH,
                        SHAPE_HEIGHT,
                    );
                    slot += 1;
                    rect
                }
            };
            let link = item
                .get("link")
                .and_then(Value::as_str)
                .and_then(sanitize_board_link);
            let added = shape_elements(
                &id,
                shape,
                rect,
                &label,
                color.as_deref(),
                link.as_deref(),
                note,
            );
            push_with_label(&mut elements, &id, added, &BTreeSet::new());
        }
    }

    let edges = list("addEdges");
    if edges.len() > MAX_SPEC_EDGES {
        return Err(format!("`patch` can add at most {MAX_SPEC_EDGES} edges"));
    }
    for edge in edges {
        let (Some(from), Some(to)) = (text(&edge, "from"), text(&edge, "to")) else {
            return Err("each item in `addEdges` requires `from` and `to`".to_string());
        };
        let rect_of = |id: &str| {
            elements
                .iter()
                .find(|el| element_id(el) == Some(id))
                .and_then(element_rect)
        };
        let (Some(from_rect), Some(to_rect)) = (rect_of(&from), rect_of(&to)) else {
            return Err(unknown(if rect_of(&from).is_none() { &from } else { &to }));
        };
        let id = match text(&edge, "id") {
            Some(id) if id.len() <= 64 && !has_id(&elements, &id) => id,
            Some(id) => return Err(format!("Edge id `{id}` is already used or too long.")),
            None => format!("edge_{}", uuid::Uuid::new_v4().simple()),
        };
        let style = match text(&edge, "style").as_deref() {
            Some("dashed") => "dashed",
            Some("dotted") => "dotted",
            _ => "solid",
        };
        let label = text(&edge, "label").map(|raw| clean_text(&raw));
        let added = arrow_elements(
            &id,
            (&from, from_rect),
            (&to, to_rect),
            label.as_deref(),
            style,
        );
        push_with_label(&mut elements, &id, added, &BTreeSet::new());
        add_bound_element(&mut elements, &from, &id, "arrow");
        add_bound_element(&mut elements, &to, &id, "arrow");
    }

    if elements.len() > MAX_RAW_ELEMENTS {
        return Err(format!("board exceeds the maximum of {MAX_RAW_ELEMENTS} elements"));
    }
    let count = elements.len();
    let mut next = scene.clone();
    match next.as_object_mut() {
        Some(obj) => {
            obj.insert("elements".to_string(), Value::Array(elements));
        }
        None => return Err("existing board scene is not an object".to_string()),
    }
    Ok((next, count))
}

#[derive(Debug, Clone)]
pub struct SemanticSummary {
    pub element_count: usize,
    pub nodes: Vec<(String, String, String, Option<String>)>,
    /// Id, from label, to label, own label.
    pub edges: Vec<(String, String, String, Option<String>)>,
    /// What each of `edges` joins, by element id, in the same order.
    edge_ends: Vec<(String, String)>,
    /// Id, text.
    pub notes: Vec<(String, String)>,
    pub text_summary: String,
}

pub fn extract_scene_semantic(scene_json: &Value, title: &str) -> SemanticSummary {
    let elements: &[Value] = match scene_json.get("elements").and_then(Value::as_array) {
        Some(arr) => arr.as_slice(),
        None => &[],
    };

    let mut bound_text: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut active_count: usize = 0;

    for el in elements {
        if el.get("isDeleted").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        active_count += 1;
        if el.get("type").and_then(Value::as_str) == Some("text")
            && let Some(cid) = el.get("containerId").and_then(Value::as_str)
            && !cid.is_empty()
        {
            let text = match el
                .get("text")
                .or_else(|| el.get("originalText"))
                .and_then(Value::as_str)
            {
                Some(raw) => clean_text(raw),
                None => String::new(),
            };
            if !text.is_empty() {
                bound_text.entry(cid.to_string()).or_default().push(text);
            }
        }
    }

    let mut nodes: Vec<(String, String, String, Option<String>)> = Vec::new();
    let mut label_by_id: BTreeMap<String, String> = BTreeMap::new();
    let mut notes: Vec<(String, String)> = Vec::new();

    for el in elements {
        if el.get("isDeleted").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        let Some(id) = el.get("id").and_then(Value::as_str) else {
            continue;
        };
        let Some(el_type) = el.get("type").and_then(Value::as_str) else {
            continue;
        };
        if matches!(el_type, "rectangle" | "ellipse" | "diamond" | "image") {
            let bound = match bound_text.get(id) {
                Some(parts) => parts.join(" / "),
                None => String::new(),
            };
            let custom = match el
                .get("customData")
                .and_then(|d| d.get("label"))
                .and_then(Value::as_str)
            {
                Some(raw) => clean_text(raw),
                None => String::new(),
            };
            let label = if !bound.is_empty() {
                bound
            } else if !custom.is_empty() {
                custom
            } else {
                format!("[{el_type}]")
            };
            let link = el
                .get("link")
                .and_then(Value::as_str)
                .and_then(sanitize_board_link);
            label_by_id.insert(id.to_string(), label.clone());
            let is_note = el
                .get("customData")
                .and_then(|d| d.get("isNote"))
                .and_then(Value::as_bool)
                == Some(true);
            if is_note {
                notes.push((id.to_string(), label));
                continue;
            }
            nodes.push((id.to_string(), el_type.to_string(), label, link));
        } else if el_type == "text" {
            let has_container = el
                .get("containerId")
                .and_then(Value::as_str)
                .is_some_and(|c| !c.is_empty());
            if !has_container {
                let text = match el
                    .get("text")
                    .or_else(|| el.get("originalText"))
                    .and_then(Value::as_str)
                {
                    Some(raw) => clean_text(raw),
                    None => String::new(),
                };
                if !text.is_empty() {
                    label_by_id.insert(id.to_string(), text.clone());
                    notes.push((id.to_string(), text));
                }
            }
        }
    }

    let mut edges: Vec<(String, String, String, Option<String>)> = Vec::new();
    let mut edge_ends: Vec<(String, String)> = Vec::new();
    for el in elements {
        if el.get("isDeleted").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        let Some(el_type) = el.get("type").and_then(Value::as_str) else {
            continue;
        };
        if el_type != "arrow" && el_type != "line" {
            continue;
        }
        let Some(id) = el.get("id").and_then(Value::as_str) else {
            continue;
        };
        let from_id = el
            .get("startBinding")
            .and_then(|b| b.get("elementId"))
            .and_then(Value::as_str);
        let to_id = el
            .get("endBinding")
            .and_then(|b| b.get("elementId"))
            .and_then(Value::as_str);
        let label = bound_text.get(id).map(|parts| parts.join(" / "));
        if from_id.is_none() && to_id.is_none() && label.is_none() {
            continue;
        }
        let from_label = match from_id {
            Some(fid) => match label_by_id.get(fid) {
                Some(l) => l.clone(),
                None => fid.to_string(),
            },
            None => "(unattached)".to_string(),
        };
        let to_label = match to_id {
            Some(tid) => match label_by_id.get(tid) {
                Some(l) => l.clone(),
                None => tid.to_string(),
            },
            None => "(unattached)".to_string(),
        };
        let end = |id: Option<&str>| id.map_or_else(String::new, str::to_string);
        edge_ends.push((end(from_id), end(to_id)));
        edges.push((id.to_string(), from_label, to_label, label));
    }

    let mut lines = vec![format!("Board: {title} ({active_count} elements)")];
    if !nodes.is_empty() {
        lines.push("Shapes:".to_string());
        for (_, kind, label, link) in nodes.iter().take(80) {
            match link {
                Some(url) => lines.push(format!("- {label} ({kind}) [{url}]")),
                None => lines.push(format!("- {label} ({kind})")),
            }
        }
    }
    if !edges.is_empty() {
        lines.push("Connections:".to_string());
        for (_, from, to, label) in edges.iter().take(80) {
            match label {
                Some(l) if !l.is_empty() => lines.push(format!("- {from} --({l})--> {to}")),
                _ => lines.push(format!("- {from} --> {to}")),
            }
        }
    }
    if !notes.is_empty() {
        lines.push("Notes:".to_string());
        for (_, note) in notes.iter().take(60) {
            lines.push(format!("- {note}"));
        }
    }

    SemanticSummary {
        element_count: active_count,
        nodes,
        edges,
        edge_ends,
        notes,
        text_summary: lines.join("\n"),
    }
}

/// The texts of `items` with no partner in `other`. Repeats count: one of two equal arrows
/// going away is a change.
fn only_in<K: Ord>(items: &[(K, String)], other: &[(K, String)]) -> Vec<String> {
    let mut unmatched: BTreeMap<&K, usize> = BTreeMap::new();
    for (key, _) in other {
        let count = unmatched.entry(key).or_insert(0);
        *count = count.saturating_add(1);
    }
    let mut found = Vec::new();
    for (key, text) in items {
        match unmatched.get_mut(key) {
            Some(count) if *count > 0 => *count = count.saturating_sub(1),
            _ => found.push(text.clone()),
        }
    }
    found
}

pub fn diff_scenes_semantic(before_scene: &Value, after_scene: &Value, title: &str) -> Value {
    let before = extract_scene_semantic(before_scene, title);
    let after = extract_scene_semantic(after_scene, title);

    let by_id = |scene: &SemanticSummary| -> BTreeMap<String, (String, Option<String>)> {
        scene
            .nodes
            .iter()
            .map(|(id, _, label, link)| (id.clone(), (label.clone(), link.clone())))
            .collect()
    };
    let before_map = by_id(&before);
    let after_map = by_id(&after);

    let mut added_nodes = Vec::new();
    let mut removed_nodes = Vec::new();
    let mut renamed_nodes = Vec::new();
    let mut relinked_nodes = Vec::new();

    for (id, (label, link)) in &after_map {
        match before_map.get(id) {
            None => added_nodes.push(label.clone()),
            Some((prev_label, prev_link)) => {
                if prev_label != label {
                    renamed_nodes.push(json!({ "before": prev_label, "after": label }));
                }
                if prev_link != link {
                    relinked_nodes.push(json!({ "label": label, "link": link }));
                }
            }
        }
    }
    for (id, (prev, _)) in &before_map {
        if !after_map.contains_key(id) {
            removed_nodes.push(prev.clone());
        }
    }

    // Compared by the shapes they join: two shapes can have the same label.
    let describe = |scene: &SemanticSummary| -> Vec<((String, String, String), String)> {
        scene
            .edges
            .iter()
            .zip(&scene.edge_ends)
            .map(|((_, from, to, label), (from_id, to_id))| {
                let (own, text) = match label.as_deref() {
                    Some(own) if !own.is_empty() => (own, format!("{from} --({own})--> {to}")),
                    _ => ("", format!("{from} --> {to}")),
                };
                ((from_id.clone(), to_id.clone(), own.to_string()), text)
            })
            .collect()
    };
    let before_edges = describe(&before);
    let after_edges = describe(&after);
    let added_edges = only_in(&after_edges, &before_edges);
    let removed_edges = only_in(&before_edges, &after_edges);

    let note_texts = |scene: &SemanticSummary| -> Vec<(String, String)> {
        scene.notes.iter().map(|(_, text)| (text.clone(), text.clone())).collect()
    };
    let before_notes = note_texts(&before);
    let after_notes = note_texts(&after);
    let added_notes = only_in(&after_notes, &before_notes);
    let removed_notes = only_in(&before_notes, &after_notes);

    json!({
        "addedNodes": added_nodes,
        "removedNodes": removed_nodes,
        "renamedNodes": renamed_nodes,
        "relinkedNodes": relinked_nodes,
        "addedEdges": added_edges,
        "removedEdges": removed_edges,
        "addedNotes": added_notes,
        "removedNotes": removed_notes,
    })
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::{
        apply_patch_to_scene, apply_patch_to_spec, diff_scenes_semantic, extract_scene_semantic,
        normalize_and_build_spec_scene, sanitize_board_link, sanitize_raw_elements,
    };

    #[test]
    fn sanitize_board_link_allows_safe_links_and_blocks_traversal_and_js() {
        assert_eq!(
            sanitize_board_link("kingscode://file/src/main.rs#L10"),
            Some("kingscode://file/src/main.rs#L10".to_string())
        );
        assert_eq!(
            sanitize_board_link("kingscode://thread/thr_123"),
            Some("kingscode://thread/thr_123".to_string())
        );
        assert_eq!(sanitize_board_link("kingscode://file/../etc/passwd"), None);
        assert_eq!(sanitize_board_link("kingscode://file/%2e%2e/secret"), None);
        assert_eq!(sanitize_board_link("javascript:alert(1)"), None);
        assert_eq!(sanitize_board_link("data:text/html,hi"), None);
        assert_eq!(
            sanitize_board_link("https://kingscode.dev"),
            Some("https://kingscode.dev".to_string())
        );
    }

    #[test]
    fn sanitize_raw_elements_strips_embeddables_and_unsafe_links() {
        let input = vec![
            json!({"id": "r1", "type": "rectangle", "x": 10, "y": 20, "link": "javascript:bad()"}),
            json!({"id": "e1", "type": "embeddable", "x": 0, "y": 0}),
            json!({"id": "f1", "type": "iframe", "x": 0, "y": 0}),
        ];
        let clean = match sanitize_raw_elements(&input) {
            Ok(els) => els,
            Err(err) => panic!("sanitize failed: {err}"),
        };
        assert_eq!(clean.len(), 1);
        let first = match clean.first() {
            Some(v) => v,
            None => panic!("expected element"),
        };
        assert_eq!(first.get("link"), Some(&serde_json::Value::Null));
    }

    #[test]
    fn spec_build_patch_and_semantic_diff_round_trip() {
        let initial_spec = json!({
            "layout": "LR",
            "nodes": [
                {"id": "api", "label": "API", "shape": "rectangle"},
                {"id": "redis", "label": "Redis", "shape": "ellipse"}
            ],
            "edges": [
                {"from": "api", "to": "redis", "label": "cache"}
            ]
        });
        let (norm, scene1, count1) = match normalize_and_build_spec_scene(&initial_spec) {
            Ok(res) => res,
            Err(err) => panic!("normalize failed: {err}"),
        };
        assert!(count1 >= 4);
        let sem1 = extract_scene_semantic(&scene1, "Arch");
        assert!(sem1.text_summary.contains("API --(cache)--> Redis"));

        let patched_spec = match apply_patch_to_spec(
            &norm,
            &json!({
                "removeIds": ["redis"],
                "addNodes": [{"id": "sqlite", "label": "SQLite", "shape": "ellipse"}],
                "addEdges": [{"from": "api", "to": "sqlite", "label": "WAL"}],
                "addNotes": [{"text": "Single writer pool"}]
            }),
        ) {
            Ok(res) => res,
            Err(err) => panic!("patch failed: {err}"),
        };
        let (_, scene2, _) = match normalize_and_build_spec_scene(&patched_spec) {
            Ok(res) => res,
            Err(err) => panic!("normalize patched failed: {err}"),
        };
        let diff = diff_scenes_semantic(&scene1, &scene2, "Arch");
        assert_eq!(diff.get("addedNodes"), Some(&json!(["SQLite"])));
        assert_eq!(diff.get("removedNodes"), Some(&json!(["Redis"])));
        assert_eq!(diff.get("addedNotes"), Some(&json!(["Single writer pool"])));
    }

    #[test]
    fn scene_patch_keeps_what_the_user_drew() {
        let scene = json!({
            "type": "excalidraw",
            "elements": [
                {"id": "api", "type": "rectangle", "x": 500, "y": 40, "width": 200, "height": 80,
                 "boundElements": [{"id": "t1", "type": "text"}, {"id": "e1", "type": "arrow"}]},
                {"id": "t1", "type": "text", "x": 510, "y": 60, "width": 40, "height": 20, "text": "API", "containerId": "api"},
                {"id": "db", "type": "ellipse", "x": 900, "y": 40, "width": 200, "height": 80},
                {"id": "e1", "type": "arrow", "x": 700, "y": 80, "width": 200, "height": 0,
                 "startBinding": {"elementId": "api"}, "endBinding": {"elementId": "db"}},
                {"id": "pen", "type": "freedraw", "x": 1, "y": 2, "width": 5, "height": 5},
                {"id": "note", "type": "text", "x": 0, "y": 300, "width": 90, "height": 20, "text": "Keep me"}
            ]
        });
        let patched = |patch: serde_json::Value| match apply_patch_to_scene(&scene, &patch) {
            Ok((next, _)) => next,
            Err(err) => panic!("patch failed: {err}"),
        };
        let find = |scene: &serde_json::Value, id: &str| {
            scene
                .get("elements")
                .and_then(serde_json::Value::as_array)
                .and_then(|els| els.iter().find(|el| el.get("id") == Some(&json!(id))).cloned())
        };

        let added = patched(json!({
            "updateNodes": [{"id": "api", "label": "Gateway"}],
            "addNodes": [{"id": "cache", "label": "Cache"}],
            "addEdges": [{"id": "e2", "from": "api", "to": "cache", "label": "reads"}]
        }));
        for id in ["e1", "pen", "note", "db"] {
            assert!(find(&added, id).is_some(), "{id} must survive");
        }
        assert_eq!(
            find(&added, "api").and_then(|el| el.get("x").cloned()),
            Some(json!(500))
        );
        let summary = extract_scene_semantic(&added, "Arch").text_summary;
        assert!(summary.contains("Gateway --(reads)--> Cache"), "{summary}");
        assert!(summary.contains("Keep me"), "{summary}");

        let removed = patched(json!({ "removeIds": ["api"] }));
        for id in ["api", "t1", "e1"] {
            assert_eq!(find(&removed, id), None, "{id} must go");
        }
        assert!(find(&removed, "pen").is_some());

        for bad in [
            json!({ "removeIds": ["ghost"] }),
            json!({ "updateNodes": [{"id": "ghost", "label": "x"}] }),
            json!({ "addEdges": [{"from": "api", "to": "ghost"}] }),
            json!({ "addNodes": [{"id": "api", "label": "dup"}] }),
        ] {
            assert!(apply_patch_to_scene(&scene, &bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn repeated_ids_and_oversized_shapes_never_reach_the_canvas() {
        let spec = json!({
            "nodes": [{ "id": "edge_0", "label": "A" }, { "id": "b", "label": "B" }],
            "edges": [{ "from": "edge_0", "to": "b" }, { "id": "b", "from": "b", "to": "edge_0" }],
            "notes": [{ "id": "b", "text": "N" }]
        });
        let scene = match normalize_and_build_spec_scene(&spec) {
            Ok((_, scene, _)) => scene,
            Err(err) => panic!("build: {err}"),
        };
        let ids: Vec<&str> = scene
            .get("elements")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|el| el.get("id").and_then(Value::as_str))
            .collect();
        let unique: std::collections::BTreeSet<&str> = ids.iter().copied().collect();
        assert_eq!(ids.len(), unique.len(), "{ids:?}");
        assert_eq!(extract_scene_semantic(&scene, "T").edges.len(), 2);

        let huge = [json!({ "id": "x", "type": "rectangle", "x": 0, "y": 0, "width": 200_000 })];
        match sanitize_raw_elements(&huge) {
            Ok(kept) => assert!(kept.is_empty()),
            Err(err) => panic!("sanitize: {err}"),
        }
    }

    #[test]
    fn an_arrow_moved_between_same_label_shapes_is_a_change() {
        let scene = |target: &str| {
            json!({ "elements": [
                { "id": "a", "type": "rectangle" }, { "id": "b", "type": "rectangle" },
                { "id": "api", "type": "ellipse" },
                { "id": "e", "type": "arrow", "startBinding": { "elementId": "api" },
                  "endBinding": { "elementId": target } }
            ] })
        };
        let diff = diff_scenes_semantic(&scene("a"), &scene("b"), "T");
        for key in ["addedEdges", "removedEdges"] {
            assert_eq!(diff.get(key).and_then(Value::as_array).map(Vec::len), Some(1));
        }
    }

    #[test]
    fn a_new_label_never_takes_an_id_the_board_already_uses() {
        let scene = json!({ "elements": [
            { "id": "cache_label", "type": "rectangle", "x": 0, "y": 0, "width": 10, "height": 10 }
        ] });
        let patched = |scene: &Value, patch: Value| match apply_patch_to_scene(scene, &patch) {
            Ok((next, _)) => next,
            Err(err) => panic!("patch: {err}"),
        };
        let added = patched(&scene, json!({ "addNodes": [{ "id": "cache", "label": "Cache" }] }));
        let summary = extract_scene_semantic(&added, "T").text_summary;
        assert!(summary.contains("Cache"), "{summary}");
        let removed = patched(&added, json!({ "removeIds": ["cache"] }));
        assert_eq!(removed.get("elements"), scene.get("elements"));

        let edge = json!([{ "id": "cache", "from": "cache_label", "to": "cache_label" }]);
        let looped = patched(&scene, json!({ "addEdges": edge }));
        let bound = looped.pointer("/elements/1/boundElements").and_then(Value::as_array);
        assert_eq!(bound.map(Vec::len), Some(0), "an unlabeled arrow has no label to bind");
    }

    #[test]
    fn the_diff_counts_repeats_and_link_changes() {
        let arrow = |id: &str| {
            json!({ "id": id, "type": "arrow", "startBinding": { "elementId": "a" },
                "endBinding": { "elementId": "b" } })
        };
        let note = |id: &str| json!({ "id": id, "type": "text", "text": "Check" });
        let shape = |path: &str| {
            json!({ "id": "a", "type": "rectangle", "link": format!("kingscode://file/{path}") })
        };
        let other = json!({ "id": "b", "type": "rectangle" });
        let before = json!({ "elements": [
            shape("src/a.ts"), other, arrow("e1"), arrow("e2"), note("n1"), note("n2")
        ] });
        let after = json!({ "elements": [shape("src/b.ts"), other, arrow("e1"), note("n1")] });
        let diff = diff_scenes_semantic(&before, &after, "T");
        for (key, expected) in [
            ("removedEdges", 1),
            ("removedNotes", 1),
            ("relinkedNodes", 1),
            ("addedEdges", 0),
            ("addedNotes", 0),
        ] {
            let found = diff.get(key).and_then(Value::as_array).map(Vec::len);
            assert_eq!(found, Some(expected), "{key}: {diff}");
        }
    }
}
