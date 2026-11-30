//! Tag values ⇄ OPC UA variants, data types and status codes.

use moviclone_model::DataType;
use moviclone_tagdb::{Quality, Sample, Value, WriteError};
use opcua::types::{DataTypeId, DataValue, DateTime, StatusCode, UAString, Variant};

/// The type a tag's values have in the tag store: scaled tags hold doubles.
pub fn eng_type(store: &moviclone_tagdb::TagStore, id: moviclone_tagdb::TagId) -> DataType {
    if store.scale(id).is_some() {
        DataType::F64
    } else {
        store.def(id).data_type
    }
}

/// The OPC UA built-in data type of a tag type.
pub fn data_type(t: DataType) -> DataTypeId {
    match t {
        DataType::Bool => DataTypeId::Boolean,
        DataType::I8 => DataTypeId::SByte,
        DataType::U8 => DataTypeId::Byte,
        DataType::I16 => DataTypeId::Int16,
        DataType::U16 => DataTypeId::UInt16,
        DataType::I32 => DataTypeId::Int32,
        DataType::U32 => DataTypeId::UInt32,
        DataType::I64 => DataTypeId::Int64,
        DataType::U64 => DataTypeId::UInt64,
        DataType::F32 => DataTypeId::Float,
        DataType::F64 => DataTypeId::Double,
        DataType::String => DataTypeId::String,
    }
}

/// A tag value as a variant of the tag's own type (`Empty` when there is none
/// yet or it does not convert).
pub fn variant(v: &Value, t: DataType) -> Variant {
    if matches!(v, Value::Null) {
        return Variant::Empty;
    }
    let int = || match v {
        Value::Int(i) => Some(*i),
        other => other.as_f64().filter(|f| f.is_finite()).map(|f| f.round() as i64),
    };
    let out = match t {
        DataType::Bool => v.as_bool().map(Variant::Boolean),
        DataType::I8 => int().and_then(|i| i8::try_from(i).ok()).map(Variant::SByte),
        DataType::U8 => int().and_then(|i| u8::try_from(i).ok()).map(Variant::Byte),
        DataType::I16 => int().and_then(|i| i16::try_from(i).ok()).map(Variant::Int16),
        DataType::U16 => int().and_then(|i| u16::try_from(i).ok()).map(Variant::UInt16),
        DataType::I32 => int().and_then(|i| i32::try_from(i).ok()).map(Variant::Int32),
        DataType::U32 => int().and_then(|i| u32::try_from(i).ok()).map(Variant::UInt32),
        DataType::I64 => int().map(Variant::Int64),
        DataType::U64 => int().and_then(|i| u64::try_from(i).ok()).map(Variant::UInt64),
        DataType::F32 => v.as_f64().map(|f| Variant::Float(f as f32)),
        DataType::F64 => v.as_f64().map(Variant::Double),
        DataType::String => Some(Variant::String(UAString::from(match v {
            Value::Text(s) => s.clone(),
            other => other.to_string(),
        }))),
    };
    out.unwrap_or(Variant::Empty)
}

/// OPC UA status of a sample.
pub fn status(s: &Sample) -> StatusCode {
    match s.quality {
        Quality::Good => StatusCode::Good,
        Quality::Uncertain => StatusCode::UncertainLastUsableValue,
        Quality::Bad if s.ts == 0 => StatusCode::BadWaitingForInitialData,
        Quality::Bad => StatusCode::BadNoCommunication,
    }
}

/// Milliseconds since the Unix epoch as an OPC UA time.
pub fn time(ms: i64) -> DateTime {
    chrono::DateTime::from_timestamp_millis(ms).map(DateTime::from).unwrap_or_else(DateTime::now)
}

/// A sample as a data value. Bad samples carry no value: clients that set no
/// data change filter are only told about value changes, and an empty value
/// is how OPC UA says "no usable value" anyway.
pub fn data_value(s: &Sample, t: DataType) -> DataValue {
    let source = if s.ts > 0 { time(s.ts) } else { DateTime::now() };
    let status = status(s);
    DataValue {
        value: Some(if status.is_bad() { Variant::Empty } else { variant(&s.value, t) }),
        status: Some(status),
        source_timestamp: Some(source),
        server_timestamp: Some(DateTime::now()),
        ..Default::default()
    }
}

/// A written variant as a value for a tag of type `t` (the tag store then
/// converts it to that type and range-checks it). Booleans go to bool tags,
/// numbers to number tags, strings to string tags.
pub fn value_of(v: &Variant, t: DataType) -> Result<Value, StatusCode> {
    let value = match v {
        Variant::Boolean(b) => Value::Bool(*b),
        Variant::SByte(x) => Value::Int((*x).into()),
        Variant::Byte(x) => Value::Int((*x).into()),
        Variant::Int16(x) => Value::Int((*x).into()),
        Variant::UInt16(x) => Value::Int((*x).into()),
        Variant::Int32(x) => Value::Int((*x).into()),
        Variant::UInt32(x) => Value::Int((*x).into()),
        Variant::Int64(x) => Value::Int(*x),
        Variant::UInt64(x) => i64::try_from(*x).map(Value::Int).unwrap_or(Value::Float(*x as f64)),
        Variant::Float(x) => Value::Float((*x).into()),
        Variant::Double(x) => Value::Float(*x),
        Variant::String(s) => Value::Text(s.as_ref().to_string()),
        _ => return Err(StatusCode::BadTypeMismatch),
    };
    let fits = match t {
        DataType::Bool => matches!(value, Value::Bool(_)),
        DataType::String => matches!(value, Value::Text(_)),
        _ => matches!(value, Value::Int(_) | Value::Float(_)),
    };
    if fits {
        Ok(value)
    } else {
        Err(StatusCode::BadTypeMismatch)
    }
}

/// The status a failed write answers.
pub fn write_status(e: &WriteError) -> StatusCode {
    match e {
        WriteError::UnknownTag(_) => StatusCode::BadNodeIdUnknown,
        WriteError::ReadOnly(_) => StatusCode::BadNotWritable,
        WriteError::BadValue(_) => StatusCode::BadOutOfRange,
        WriteError::NoDriver(_) => StatusCode::BadNoCommunication,
        WriteError::Device(_) => StatusCode::BadDeviceFailure,
        WriteError::Timeout => StatusCode::BadTimeout,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn values_convert_both_ways() {
        assert_eq!(variant(&Value::Float(12.5), DataType::F64), Variant::Double(12.5));
        assert_eq!(variant(&Value::Int(300), DataType::U8), Variant::Empty, "out of range");
        assert_eq!(variant(&Value::Float(2.6), DataType::I16), Variant::Int16(3));
        assert_eq!(variant(&Value::Bool(true), DataType::Bool), Variant::Boolean(true));
        assert_eq!(variant(&Value::Null, DataType::F32), Variant::Empty);
        assert_eq!(variant(&Value::Int(7), DataType::String), Variant::String("7".into()));
        assert_eq!(value_of(&Variant::UInt16(9), DataType::F32), Ok(Value::Int(9)));
        assert_eq!(value_of(&Variant::Double(1.5), DataType::F64), Ok(Value::Float(1.5)));
        assert_eq!(value_of(&Variant::Empty, DataType::F64), Err(StatusCode::BadTypeMismatch));
        assert_eq!(value_of(&Variant::String("1".into()), DataType::F64), Err(StatusCode::BadTypeMismatch));
        assert_eq!(value_of(&Variant::Double(1.0), DataType::Bool), Err(StatusCode::BadTypeMismatch));
        let bad = Sample { value: Value::Null, quality: Quality::Bad, ts: 0 };
        assert_eq!(status(&bad), StatusCode::BadWaitingForInitialData);
        assert_eq!(time(1_700_000_000_000).as_chrono().timestamp_millis(), 1_700_000_000_000);
    }
}
