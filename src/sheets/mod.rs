//! Spreadsheet-specific concerns only.
//!
//! Sheet CRUD used to live here as a thin pass-through to `DriveClient`; it now
//! goes straight to the generic drive file endpoints, with
//! the `.xlsx` mime type (see `drive::storage::native_types`) marking a file as
//! a spreadsheet — a spreadsheet *is* an OOXML workbook. What remains is what drive has no notion of:
//! named ranges and the AI features.

pub mod ai;
pub mod named_ranges;
