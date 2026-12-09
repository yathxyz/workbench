//! Optional listener handoff. The supervisor retains the sockets across web restarts;
//! SCM_RIGHTS gives this process its own close-on-exec descriptors, not raw fd numbers.
use std::io::IoSliceMut;
use std::mem::MaybeUninit;
use std::net::SocketAddr;

use anyhow::{Context, Result, ensure};
use rustix::net::{RecvAncillaryBuffer, RecvAncillaryMessage, RecvFlags, ReturnFlags, recvmsg};
use tokio::net::TcpListener;

pub fn from_stdin(
    web: SocketAddr,
    api: Option<SocketAddr>,
) -> Result<(TcpListener, Option<TcpListener>)> {
    ensure!(Some(web) != api, "web and API need distinct listeners");
    let mut space = [MaybeUninit::uninit(); rustix::cmsg_space!(ScmRights(2))];
    let mut control = RecvAncillaryBuffer::new(&mut space);
    let msg = recvmsg(
        std::io::stdin(),
        &mut [IoSliceMut::new(&mut [0])],
        &mut control,
        RecvFlags::CMSG_CLOEXEC,
    )?;
    ensure!(
        msg.bytes == 1 && !msg.flags.contains(ReturnFlags::CTRUNC),
        "invalid listener handoff"
    );
    let mut messages = control.drain();
    let Some(RecvAncillaryMessage::ScmRights(mut fds)) = messages.next() else {
        anyhow::bail!("expected listener descriptors");
    };
    let mut take = |addr| -> Result<_> {
        let fd = fds.next().context("missing listener descriptor")?;
        let tcp = std::net::TcpListener::from(fd);
        ensure!(
            rustix::net::sockopt::socket_acceptconn(&tcp)?
                && tcp.local_addr()? == addr
                && rustix::net::sockopt::socket_protocol(&tcp)? == Some(rustix::net::ipproto::TCP),
            "expected a listening TCP socket at {addr}"
        );
        tcp.set_nonblocking(true)?;
        Ok(TcpListener::from_std(tcp)?)
    };
    let pair = (take(web)?, api.map(take).transpose()?);
    ensure!(
        fds.next().is_none() && messages.next().is_none(),
        "unexpected extra listener descriptors"
    );
    Ok(pair)
}
