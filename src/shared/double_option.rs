use serde::{Deserialize, Deserializer};

/// Tell an absent field (`None`) from one explicitly sent as `null` (`Some(None)`).
///
/// Every `Option<Option<T>>` field in a patch request needs this. Left to itself serde reads both
/// as the outer `None`, so "clear it" is taken for "leave it alone" and the request succeeds
/// having changed nothing (#407). `default` is needed too: naming a deserializer turns off serde's
/// own handling of a missing `Option`.
///
/// ```ignore
/// #[serde(default, deserialize_with = "double_option")]
/// #[schema(value_type = Option<String>)]
/// pub color: Option<Option<String>>,
/// ```
pub fn double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}
