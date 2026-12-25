# Foreign code

`vt100/` is the crate [vt100](https://crates.io/crates/vt100) 0.16.2 as published, under its own licence (`vt100/LICENSE`), with the changes below.
`Cargo.toml` puts it in the place of the published crate.
It is no member of the workspace, so `cargo fmt` and `cargo clippy` leave it alone.
The files that only serve its publication are left out.

| Where | Change | Why |
|---|---|---|
| `Cargo.toml`, `vte` | without its default feature | vte then keeps a control sequence in a buffer of fixed size: a control sequence cannot make the hub's memory grow |
| `src/grid.rs`, `insert_lines`, `delete_lines`, `scroll_up`, `scroll_down` | the count is limited to the rows that can move, and these are moved once | a count larger than the screen is limited to the screen, and the work of a control sequence does not grow beyond it |
| `src/grid.rs`, `insert_cells`, `delete_cells`; `src/row.rs`, `insert`, `remove` | the row is shifted once for all cells, and the count is limited | the work of a control sequence does not grow beyond the screen |
| `src/grid.rs`, `col_wrap` | returns when the screen has a single row | wrapping a line on a screen of one row panicked |
| `src/row.rs`, `resize` | shortens through `truncate` | narrowing a screen through a wide character left half of it, and the next change of that row panicked |

Change nothing else here.
The copy can go once a release of vt100 has all of this and passes the tests below.
They are in `crates/wb-hub/src/pty/vt.rs`.
