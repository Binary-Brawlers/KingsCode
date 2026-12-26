//! SemVer precedence, ignoring build metadata. Numeric identifiers sort by
//! digit count then lexically, so even arbitrarily large components are safe.

#[derive(Eq, PartialEq, Ord, PartialOrd)]
enum Identifier<'a> {
    Numeric(usize, &'a str),
    Text(&'a str),
}

#[derive(Eq, PartialEq, Ord, PartialOrd)]
pub(super) struct Version<'a> {
    core: [Identifier<'a>; 3],
    release: bool,
    pre: Vec<Identifier<'a>>,
}

fn valid_identifier(part: &str) -> bool {
    !part.is_empty() && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn numeric(part: &str) -> Option<Identifier<'_>> {
    if part.is_empty()
        || (part.starts_with('0') && part.len() > 1)
        || !part.bytes().all(|b| b.is_ascii_digit())
    {
        None
    } else {
        Some(Identifier::Numeric(part.len(), part))
    }
}

pub(super) fn parse(version: &str) -> Option<Version<'_>> {
    let version = match version.split_once('+') {
        Some((version, build)) if build.split('.').all(valid_identifier) => version,
        Some(_) => return None,
        None => version,
    };
    let mut pre = Vec::new();
    let core = match version.split_once('-') {
        Some((core, identifiers)) => {
            for part in identifiers.split('.') {
                if !valid_identifier(part) {
                    return None;
                }
                match numeric(part) {
                    Some(n) => pre.push(n),
                    None if part.bytes().all(|b| b.is_ascii_digit()) => return None,
                    None => pre.push(Identifier::Text(part)),
                }
            }
            core
        }
        None => version,
    };
    let mut parts = core.split('.');
    let (Some(major), Some(minor), Some(patch), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return None;
    };
    let (Some(major), Some(minor), Some(patch)) = (numeric(major), numeric(minor), numeric(patch))
    else {
        return None;
    };
    Some(Version {
        core: [major, minor, patch],
        release: pre.is_empty(),
        pre,
    })
}
