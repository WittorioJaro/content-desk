//! Numbers written the way JavaScript's `JSON.stringify` writes them: integral values without a
//! fraction (`500`, not `500.0`), everything else as the shortest round-trip decimal. Keeps files
//! written by this build byte-compatible with the original Electron app's.

use serde::Serializer;
use std::collections::BTreeMap;

pub fn num<S: Serializer>(v: &f64, s: S) -> Result<S::Ok, S::Error> {
    if v.fract() == 0.0 && v.abs() < 9.0e15 {
        s.serialize_i64(*v as i64)
    } else {
        s.serialize_f64(*v)
    }
}

pub fn opt<S: Serializer>(v: &Option<f64>, s: S) -> Result<S::Ok, S::Error> {
    match v {
        Some(x) => num(x, s),
        None => s.serialize_none(),
    }
}

pub fn map<S: Serializer>(m: &BTreeMap<String, f64>, s: S) -> Result<S::Ok, S::Error> {
    use serde::ser::SerializeMap;
    let mut out = s.serialize_map(Some(m.len()))?;
    for (k, v) in m {
        out.serialize_entry(k, &Js(*v))?;
    }
    out.end()
}

/// A number that serializes JS-style.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Js(pub f64);

impl serde::Serialize for Js {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        num(&self.0, s)
    }
}

/// `serde_json::Value` for a number, JS-style.
pub fn value(v: f64) -> serde_json::Value {
    if v.fract() == 0.0 && v.abs() < 9.0e15 {
        serde_json::Value::from(v as i64)
    } else {
        serde_json::Number::from_f64(v).map(serde_json::Value::Number).unwrap_or(serde_json::Value::Null)
    }
}
