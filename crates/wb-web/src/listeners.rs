//! Optional cross-process listener handoff. SCM_RIGHTS gives this process
//! close-on-exec descriptors, not raw fd numbers.
use std::io::IoSliceMut;
use std::mem::MaybeUninit;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::os::fd::OwnedFd;

use anyhow::{Context, Result, ensure};
use rustix::io::Errno;
use rustix::net::{RecvAncillaryBuffer, RecvAncillaryMessage, RecvFlags, ReturnFlags, recvmsg};
use tokio::net::TcpListener;

pub fn from_stdin(
    web: SocketAddr,
    other: Option<SocketAddr>,
    local: bool,
) -> Result<(TcpListener, Option<TcpListener>)> {
    ensure!(Some(web) != other, "listeners must be distinct");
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
    let web = adopt(fds.next().context("missing web listener descriptor")?, web)?;
    let other = match (other, fds.next()) {
        (Some(addr), Some(fd)) => Some(adopt(fd, addr)?),
        (Some(_), None) if !local => anyhow::bail!("missing API listener descriptor"),
        (None, Some(_)) => anyhow::bail!("unexpected extra listener descriptor"),
        (_, None) => None,
    };
    ensure!(
        fds.next().is_none() && messages.next().is_none(),
        "unexpected extra listener descriptors"
    );
    Ok((web, other))
}

pub fn local_companion(addr: SocketAddr) -> SocketAddr {
    let ip = if addr.is_ipv4() {
        IpAddr::V6(Ipv6Addr::LOCALHOST)
    } else {
        IpAddr::V4(Ipv4Addr::LOCALHOST)
    };
    SocketAddr::new(ip, addr.port())
}

pub async fn bind_local_companion(addr: SocketAddr) -> Result<Option<TcpListener>> {
    match TcpListener::bind(addr).await {
        Ok(listener) => Ok(Some(listener)),
        Err(e)
            if matches!(
                Errno::from_io_error(&e),
                Some(Errno::AFNOSUPPORT | Errno::PROTONOSUPPORT)
            ) =>
        {
            Ok(None)
        }
        Err(e) => Err(e).with_context(|| format!("cannot reserve local listener on {addr}")),
    }
}

fn adopt(fd: OwnedFd, addr: SocketAddr) -> Result<TcpListener> {
    let tcp = std::net::TcpListener::from(fd);
    ensure!(
        rustix::net::sockopt::socket_acceptconn(&tcp)?
            && tcp.local_addr()? == addr
            && rustix::net::sockopt::socket_protocol(&tcp)? == Some(rustix::net::ipproto::TCP),
        "expected a listening TCP socket at {addr}"
    );
    tcp.set_nonblocking(true)?;
    Ok(TcpListener::from_std(tcp)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn inherited_listener_must_match_configured_interface_and_port() {
        let tcp = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let bound = tcp.local_addr().unwrap();
        let wrong_ip = SocketAddr::new("127.0.0.2".parse().unwrap(), bound.port());
        let wrong_port = SocketAddr::new(bound.ip(), bound.port() ^ 1);
        for expected in [wrong_ip, wrong_port] {
            assert!(adopt(tcp.try_clone().unwrap().into(), expected).is_err());
        }
        assert_eq!(
            adopt(tcp.into(), bound).unwrap().local_addr().unwrap(),
            bound
        );
    }
}
