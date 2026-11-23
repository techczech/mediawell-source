"""Check the owner of a loopback listener before sending a recognition raster."""
import ipaddress
import subprocess

# A loopback port can belong to a tunnel. Accept only recognised local runtime
# processes and recheck the listener immediately before the image request.
def listener(port, names, *, host=None, wildcard=False):
    family = 6 if host == '::1' else 4
    expected = ({f'[{host}]:{port}' if family == 6 else f'{host}:{port}'} if host
                else {f'127.0.0.1:{port}', f'*:{port}'})
    all_interfaces = {f'*:{port}', f'0.0.0.0:{port}', f'[::]:{port}'}
    if wildcard:
        expected = all_interfaces
    command = ['/usr/sbin/lsof', '-nP', '-a', f'-i{family}TCP:{port}', '-sTCP:LISTEN', '-Fpcn']
    if host:
        command.extend(('+c', '0'))  # Include the full Python executable name.
    try:
        result = subprocess.run(command, capture_output=True, text=True, timeout=2, check=True)
        lines = result.stdout.splitlines()
        owners = [line[1:] for line in lines if line.startswith('p')]
        commands = {line[1:] for line in lines if line.startswith('c')}
        addresses = {line[1:] for line in lines if line.startswith('n')}
        if host and not wildcard and addresses & all_interfaces:
            return None
        if len(owners) == 1 and commands and commands <= names and addresses & expected:
            return owners[0]
    except (OSError, subprocess.SubprocessError, UnicodeError):
        return None
    return None


def _loopback_peer(connection):
    _, arrow, peer = connection.partition('->')
    address, colon, port = peer.rpartition(':')
    if not arrow or not colon or not port.isdecimal():
        return False
    try:
        ip = ipaddress.ip_address(address.removeprefix('[').removesuffix(']'))
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    return ip.is_loopback


def local_tcp_peers(owner, binding):
    # Include the verified listening socket so a successful inspection can also
    # confirm the recognition server runs on this Mac when it has no peers.
    command = ['/usr/sbin/lsof', '-nP', '-a', '-p', owner, '-iTCP', '-FpnT', '-Ts']
    try:
        result = subprocess.run(command, capture_output=True, text=True, timeout=2, check=True)
    except (OSError, subprocess.SubprocessError, UnicodeError):
        return False
    if result.stderr:
        return False
    process, *sockets = result.stdout.split('\nf')
    if process != 'p' + owner:
        return False
    listening = False
    for fields in sockets:
        names = [line[1:] for line in fields.splitlines() if line.startswith('n')]
        states = [line[4:] for line in fields.splitlines() if line.startswith('TST=')]
        if len(names) != 1 or len(states) != 1:
            return False
        name, state = names[0], states[0]
        if state == 'LISTEN':
            listening |= name == binding
        elif state == 'ESTABLISHED':
            if not _loopback_peer(name):
                return False
        elif state not in {'CLOSED', 'SYN_SENT', 'SYN_RCVD', 'CLOSE_WAIT',
                          'FIN_WAIT_1', 'FIN_WAIT_2', 'CLOSING', 'LAST_ACK', 'TIME_WAIT'}:
            return False
    return listening


def forwarding(*rows):
    return any(any(row.get(key) for key in ('remote_host', 'remote_model', 'is_remote', 'is_cloud')) for row in rows)
