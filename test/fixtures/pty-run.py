import os, pty, select, subprocess, sys

master, slave = pty.openpty()
proc = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave, start_new_session=True, close_fds=True)
os.close(slave)
stdin_fd = sys.stdin.fileno()
stdin_open = True
while True:
    fds = [master] + ([stdin_fd] if stdin_open else [])
    try:
        readable, _, _ = select.select(fds, [], [], 0.05)
    except InterruptedError:
        continue
    if master in readable:
        try:
            data = os.read(master, 65536)
        except OSError:
            break
        if not data:
            break
        os.write(1, data)
    if stdin_open and stdin_fd in readable:
        try:
            data = os.read(stdin_fd, 65536)
        except OSError:
            data = b""
        if not data:
            stdin_open = False
        else:
            os.write(master, data)
    if proc.poll() is not None:
        # drain remaining output
        while True:
            try:
                r, _, _ = select.select([master], [], [], 0)
            except InterruptedError:
                break
            if not r:
                break
            try:
                data = os.read(master, 65536)
            except OSError:
                data = b""
            if not data:
                break
            os.write(1, data)
        break

code = proc.wait()
try:
    os.close(master)
except OSError:
    pass
sys.exit(code)
