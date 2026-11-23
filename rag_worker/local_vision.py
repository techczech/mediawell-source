"""Check the owner of a loopback listener before sending a recognition raster."""
import subprocess

# A loopback port can belong to a tunnel. Accept only recognised local runtime
# processes and recheck the listener immediately before the image request.
def listener(port, names, *, host=None):
    family = 6 if host == '::1' else 4
    expected = ({f'[{host}]:{port}' if family == 6 else f'{host}:{port}'} if host
                else {f'127.0.0.1:{port}', f'*:{port}'})
    command = ['/usr/sbin/lsof', '-nP', '-a', f'-i{family}TCP:{port}', '-sTCP:LISTEN', '-Fpcn']
    if host:
        command.extend(('+c', '0'))  # Include the full Python executable name.
    try:
        result = subprocess.run(command, capture_output=True, text=True, timeout=2, check=True)
        lines = result.stdout.splitlines()
        owners = [line[1:] for line in lines if line.startswith('p')]
        commands = {line[1:] for line in lines if line.startswith('c')}
        addresses = {line[1:] for line in lines if line.startswith('n')}
        if len(owners) == 1 and commands and commands <= names and addresses & expected:
            return owners[0]
    except (OSError, subprocess.SubprocessError, UnicodeError):
        return None
    return None


def forwarding(*rows):
    return any(any(row.get(key) for key in ('remote_host', 'remote_model', 'is_remote', 'is_cloud')) for row in rows)
