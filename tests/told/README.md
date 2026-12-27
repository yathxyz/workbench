# One session, told by each harness

The files in `crates/wb-web/src/tree/told/` are transcripts of one made-up session.
Claude Code, omp and Codex wrote them themselves; only the model behind them is made up.
`words.mjs` holds what is said in the session, and `claude.mjs`, `omp.mjs` and `codex.mjs` tell it to one program each, with that program's own tools.
`mock.mjs` is the model server: it answers from the conversation in a request, never from a count of requests.
`stage.mjs` makes the project and types into the program's terminal as a person would.
Codex has no terminal here: its driver speaks to `codex app-server`, in the paginated history that current versions write.

Record a session again with `tests/told/record.sh claude "$(command -v claude)"`, or `omp` or `codex` in place of `claude`.
This replaces that harness's folder in `told/`.
It needs `bwrap`, `tmux`, `git` and Node on a NixOS machine; `TOLD_NODE` names Node when it is not on the path.
The program runs without a network, in an empty home, under another user name and host name.
`TOLD_WORK` names the folder for the run, which also keeps every request (`log/requests.jsonl`) and, after a failure, the screen (`log/screen.txt`).

`keep.mjs` copies the transcripts out.
It leaves each record as it was written, except that system prompts and tool lists stored in one are cut short.
For Codex a system prompt is also a long message of the developer; the short ones stay whole.
It fails when a file has the name of this machine or its user, or a mail address.
Never edit a transcript by hand: change the driver and record again.

To add a harness, write its driver, name its folder of transcripts in `keep.mjs`, and add its wire to `mock.mjs` if it speaks another one.
