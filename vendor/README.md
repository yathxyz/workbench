# Foreign code

`vt100/` is the crate [vt100](https://crates.io/crates/vt100) 0.16.2 as published, under its own licence (`vt100/LICENSE`), with the changes below.
`Cargo.toml` puts it in the place of the published crate.
It is no member of the workspace, so `cargo fmt` and `cargo clippy` leave it alone.
The files that only serve its publication are left out.

| Where | Change | Why |
|---|---|---|
| `src/grid.rs`, `insert_cells`, `insert_lines`, `scroll_down` | the count is limited | a count larger than the screen is limited to the screen |
| `src/grid.rs`, `col_wrap` | returns when the screen has a single row | wrapping a line on a screen of one row panicked |
| `src/row.rs`, `resize` | shortens through `truncate` | narrowing a screen through a wide character left half of it, and the next change of that row panicked |

Change nothing else here.
The copy can go once a release of vt100 has all of this and limits every count to the screen, that of `CSI b` included.
The tests in `crates/wb-hub/src/pty/vt.rs` say whether a release does.
