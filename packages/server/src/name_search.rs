//! Plural-tolerant search of pantry names and recipe titles.
//!
//! Port of `packages/shared/src/name-search.ts`, which explains the rules:
//! change both. The cases in `name-search-cases.json` run against both.

/// SQLite GLOB patterns for the other form (singular or plural) of the last
/// word in `query`, to match against `' ' || lower(name) || ' '`. They only
/// add rows to the caller's substring match.
pub fn name_search_globs(query: &str) -> Vec<String> {
    let q = query.trim().to_ascii_lowercase();
    if q.contains(['*', '?', '[', ']']) {
        return Vec::new();
    }
    let head = q.trim_end_matches(|c: char| c.is_ascii_lowercase());
    let word = &q[head.len()..];
    if word.len() < 3 {
        return Vec::new();
    }

    let mut globs = Vec::new();
    let anywhere = |w: String| format!("*{head}{w}*");
    let mut whole_word = |w: String| {
        if w.len() >= 3 {
            globs.push(format!("*[^a-z0-9]{head}{w}[^a-z0-9]*"));
        }
    };

    // Singular typed. A plural in -s or -es already contains it.
    if let Some(stem) = word.strip_suffix("fe").or_else(|| word.strip_suffix('f')) {
        whole_word(format!("{stem}ves"));
    }
    // Plural typed. A wrong guess is not a word, so it finds nothing.
    if let Some(stem) = word.strip_suffix('s') {
        whole_word(stem.to_string());
    }
    if let Some(stem) = word.strip_suffix("es") {
        if ["o", "s", "x", "z", "ch", "sh"].iter().any(|e| stem.ends_with(e)) {
            whole_word(stem.to_string());
        }
    }
    if let Some(stem) = word.strip_suffix("ves") {
        whole_word(format!("{stem}f"));
        whole_word(format!("{stem}fe"));
    }
    // y/ies matches anywhere, so "berry" finds Strawberries.
    if let Some(stem) = word.strip_suffix('y').filter(|s| ends_in_consonant(s)) {
        globs.push(anywhere(format!("{stem}ies")));
    }
    if let Some(stem) = word.strip_suffix("ies").filter(|s| s.len() >= 2 && ends_in_consonant(s)) {
        globs.push(anywhere(format!("{stem}y")));
    }
    globs
}

fn ends_in_consonant(s: &str) -> bool {
    s.ends_with(|c: char| !"aeiou".contains(c))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    #[derive(serde::Deserialize)]
    struct Case {
        query: String,
        finds: Vec<String>,
        skips: Vec<String>,
    }

    #[test]
    fn shared_cases() {
        let cases: Vec<Case> =
            serde_json::from_str(include_str!("../../shared/src/name-search-cases.json")).unwrap();
        let conn = Connection::open_in_memory().unwrap();
        let finds = |query: &str, name: &str| -> bool {
            let like: bool = conn
                .query_row("SELECT ?1 LIKE ?2 COLLATE NOCASE", [name, &format!("%{query}%")], |r| r.get(0))
                .unwrap();
            like || name_search_globs(query).iter().any(|g| {
                conn.query_row("SELECT (' ' || lower(?1) || ' ') GLOB ?2", [name, g], |r| r.get::<_, bool>(0))
                    .unwrap()
            })
        };
        for c in cases {
            for name in &c.finds {
                assert!(finds(&c.query, name), "{:?} should find {name}", c.query);
            }
            for name in &c.skips {
                assert!(!finds(&c.query, name), "{:?} should not find {name}", c.query);
            }
        }
    }

    #[test]
    fn short_words_and_wildcards_add_no_patterns() {
        for q in ["", "  ", "s", "as", "egg*", "egg?", "[eggs]"] {
            assert!(name_search_globs(q).is_empty(), "{q:?}");
        }
    }
}
