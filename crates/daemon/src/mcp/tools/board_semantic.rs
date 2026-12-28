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
        if !x_ok || !y_ok {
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
            if let Some(id) = e.get("id").and_then(Value::as_str).map(str::trim)
                && !id.is_empty()
                && id.len() <= 64
            {
                entry.insert("id".to_string(), json!(id));
            }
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
            if let Some(id) = note.get("id").and_then(Value::as_str).map(str::trim)
                && !id.is_empty()
                && id.len() <= 64
            {
                entry.insert("id".to_string(), json!(id));
            }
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

/// Builds a simple, valid fallback Excalidraw scene from a normalized diagram spec so headless
/// reads and `.excalidraw` exports work immediately before the frontend materializes rich bindings.
fn build_minimal_fallback_scene(normalized_spec: &Value) -> Value {
    let empty: Vec<Value> = Vec::new();
    let nodes = match normalized_spec.get("nodes").and_then(Value::as_array) {
        Some(arr) => arr.as_slice(),
        None => empty.as_slice(),
    };
    let edges = match normalized_spec.get("edges").and_then(Value::as_array) {
        Some(arr) => arr.as_slice(),
        None => empty.as_slice(),
    };
    let notes = match normalized_spec.get("notes").and_then(Value::as_array) {
        Some(arr) => arr.as_slice(),
        None => empty.as_slice(),
    };
    let layout = match normalized_spec.get("layout").and_then(Value::as_str) {
        Some(v) => v,
        None => "TB",
    };

    let mut elements = Vec::new();
    let mut coords: BTreeMap<String, (f64, f64, f64, f64)> = BTreeMap::new();

    for (idx, node) in nodes.iter().enumerate() {
        let Some(id) = node.get("id").and_then(Value::as_str) else {
            continue;
        };
        let label = match node.get("label").and_then(Value::as_str) {
            Some(v) => v,
            None => id,
        };
        let shape = match node.get("shape").and_then(Value::as_str) {
            Some(v) => v,
            None => "rectangle",
        };
        let w = 200.0_f64;
        let h = 80.0_f64;
        let (x, y) = if layout == "LR" {
            (80.0 + (idx as f64) * 260.0, 80.0)
        } else {
            let col = idx % 3;
            let row = idx / 3;
            (80.0 + (col as f64) * 260.0, 80.0 + (row as f64) * 150.0)
        };
        coords.insert(id.to_string(), (x, y, w, h));
        let link = match node.get("link") {
            Some(v) => v.clone(),
            None => Value::Null,
        };
        let text_id = format!("{id}_label");
        elements.push(json!({
            "id": id,
            "type": shape,
            "x": x,
            "y": y,
            "width": w,
            "height": h,
            "angle": 0,
            "strokeColor": "#1971c2",
            "backgroundColor": "#a5d8ff",
            "fillStyle": "solid",
            "strokeWidth": 2,
            "strokeStyle": "solid",
            "roughness": 1,
            "opacity": 100,
            "groupIds": [],
            "roundness": { "type": 3 },
            "boundElements": [{ "id": text_id, "type": "text" }],
            "link": link,
            "isDeleted": false,
            "customData": { "specNodeId": id, "label": label },
        }));
        elements.push(json!({
            "id": text_id,
            "type": "text",
            "x": x + 16.0,
            "y": y + 28.0,
            "width": w - 32.0,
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
            "fontSize": 18,
            "fontFamily": 5,
            "textAlign": "center",
            "verticalAlign": "middle",
            "containerId": id,
            "isDeleted": false,
        }));
    }

    for (idx, edge) in edges.iter().enumerate() {
        let Some(from) = edge.get("from").and_then(Value::as_str) else {
            continue;
        };
        let Some(to) = edge.get("to").and_then(Value::as_str) else {
            continue;
        };
        let Some(&(fx, fy, fw, fh)) = coords.get(from) else {
            continue;
        };
        let Some(&(tx, ty, tw, th)) = coords.get(to) else {
            continue;
        };
        let eid = match edge.get("id").and_then(Value::as_str) {
            Some(v) => v.to_string(),
            None => format!("edge_{idx}_{from}_{to}"),
        };
        let sx = fx + fw / 2.0;
        let sy = fy + fh / 2.0;
        let dx = (tx + tw / 2.0) - sx;
        let dy = (ty + th / 2.0) - sy;
        let stroke_style = match edge.get("style").and_then(Value::as_str) {
            Some(v) => v,
            None => "solid",
        };
        elements.push(json!({
            "id": eid,
            "type": "arrow",
            "x": sx,
            "y": sy,
            "width": dx.abs(),
            "height": dy.abs(),
            "points": [[0, 0], [dx, dy]],
            "strokeColor": "#495057",
            "strokeStyle": stroke_style,
            "startBinding": { "elementId": from, "focus": 0, "gap": 4 },
            "endBinding": { "elementId": to, "focus": 0, "gap": 4 },
            "isDeleted": false,
        }));
        if let Some(label) = edge.get("label").and_then(Value::as_str) {
            elements.push(json!({
                "id": format!("{eid}_label"),
                "type": "text",
                "x": sx + dx / 2.0,
                "y": sy + dy / 2.0,
                "width": 120.0,
                "height": 20.0,
                "text": label,
                "originalText": label,
                "fontSize": 14,
                "fontFamily": 5,
                "containerId": eid,
                "isDeleted": false,
            }));
        }
    }

    for (idx, note) in notes.iter().enumerate() {
        let Some(text) = note.get("text").and_then(Value::as_str) else {
            continue;
        };
        let nid = match note.get("id").and_then(Value::as_str) {
            Some(v) => v.to_string(),
            None => format!("note_{idx}"),
        };
        elements.push(json!({
            "id": nid,
            "type": "text",
            "x": 80.0 + (idx as f64) * 220.0,
            "y": 16.0,
            "width": 200.0,
            "height": 40.0,
            "text": text,
            "originalText": text,
            "fontSize": 15,
            "fontFamily": 5,
            "isDeleted": false,
        }));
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

#[derive(Debug, Clone)]
pub struct SemanticSummary {
    pub element_count: usize,
    pub nodes: Vec<(String, String, String, Option<String>)>,
    pub edges: Vec<(String, String, Option<String>)>,
    pub notes: Vec<String>,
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
    let mut notes: Vec<String> = Vec::new();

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
                    notes.push(text);
                }
            }
        }
    }

    let mut edges: Vec<(String, String, Option<String>)> = Vec::new();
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
        edges.push((from_label, to_label, label));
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
        for (from, to, label) in edges.iter().take(80) {
            match label {
                Some(l) if !l.is_empty() => lines.push(format!("- {from} --({l})--> {to}")),
                _ => lines.push(format!("- {from} --> {to}")),
            }
        }
    }
    if !notes.is_empty() {
        lines.push("Notes:".to_string());
        for note in notes.iter().take(60) {
            lines.push(format!("- {note}"));
        }
    }

    SemanticSummary {
        element_count: active_count,
        nodes,
        edges,
        notes,
        text_summary: lines.join("\n"),
    }
}

pub fn diff_scenes_semantic(before_scene: &Value, after_scene: &Value, title: &str) -> Value {
    let before = extract_scene_semantic(before_scene, title);
    let after = extract_scene_semantic(after_scene, title);

    let before_map: BTreeMap<&str, &str> = before
        .nodes
        .iter()
        .map(|(id, _, label, _)| (id.as_str(), label.as_str()))
        .collect();
    let after_map: BTreeMap<&str, &str> = after
        .nodes
        .iter()
        .map(|(id, _, label, _)| (id.as_str(), label.as_str()))
        .collect();

    let mut added_nodes = Vec::new();
    let mut removed_nodes = Vec::new();
    let mut renamed_nodes = Vec::new();

    for (id, label) in &after_map {
        match before_map.get(id) {
            None => added_nodes.push((*label).to_string()),
            Some(prev) if prev != label => {
                renamed_nodes.push(json!({ "before": *prev, "after": *label }));
            }
            _ => {}
        }
    }
    for (id, prev) in &before_map {
        if !after_map.contains_key(id) {
            removed_nodes.push((*prev).to_string());
        }
    }

    let before_edges: BTreeSet<String> = before
        .edges
        .iter()
        .map(|(f, t, l)| match l {
            Some(label) if !label.is_empty() => format!("{f} --({label})--> {t}"),
            _ => format!("{f} --> {t}"),
        })
        .collect();
    let after_edges: BTreeSet<String> = after
        .edges
        .iter()
        .map(|(f, t, l)| match l {
            Some(label) if !label.is_empty() => format!("{f} --({label})--> {t}"),
            _ => format!("{f} --> {t}"),
        })
        .collect();
    let added_edges: Vec<String> = after_edges.difference(&before_edges).cloned().collect();
    let removed_edges: Vec<String> = before_edges.difference(&after_edges).cloned().collect();

    let before_notes: BTreeSet<&str> = before.notes.iter().map(String::as_str).collect();
    let after_notes: BTreeSet<&str> = after.notes.iter().map(String::as_str).collect();
    let added_notes: Vec<String> = after_notes
        .difference(&before_notes)
        .map(|s| (*s).to_string())
        .collect();
    let removed_notes: Vec<String> = before_notes
        .difference(&after_notes)
        .map(|s| (*s).to_string())
        .collect();

    json!({
        "addedNodes": added_nodes,
        "removedNodes": removed_nodes,
        "renamedNodes": renamed_nodes,
        "addedEdges": added_edges,
        "removedEdges": removed_edges,
        "addedNotes": added_notes,
        "removedNotes": removed_notes,
    })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{
        apply_patch_to_spec, diff_scenes_semantic, extract_scene_semantic,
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
}
