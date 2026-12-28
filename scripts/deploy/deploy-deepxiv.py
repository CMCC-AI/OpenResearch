#!/usr/bin/env python3
"""Build, validate, and deploy native packages/deepxiv API to the literature peer."""
import argparse
import json
import pathlib
import shlex
import shutil
import subprocess
import tarfile
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[2]
DEFAULT_CORE = "root@10.7.0.18"
DEFAULT_PEER = "ubuntu@81.70.174.140"
DEFAULT_PROXY_JUMP = "root@10.7.0.18"
DEFAULT_IMAGE_PREFIX = "mobilesci-deepxiv"


def run(args, **kwargs):
    print("+", shlex.join(map(str, args)), flush=True)
    return subprocess.run(list(map(str, args)), check=True, **kwargs)


def ssh_cmd(target, proxy_jump=None):
    cmd = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15"]
    if proxy_jump:
        cmd.extend(["-J", proxy_jump])
    cmd.append(target)
    return cmd


def scp_cmd(proxy_jump=None):
    cmd = ["scp", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15"]
    if proxy_jump:
        cmd.extend(["-J", proxy_jump])
    return cmd


def patch_tunnel_unit(unit_text, remote_port=3005, local_port=3005):
    """Ensure the SSH tunnel forwards local_port -> remote_port on the literature peer."""
    import re
    replacement = f"-L 127.0.0.1:{local_port}:127.0.0.1:{remote_port}"
    updated, count = re.subn(r"-L\s+127\.0\.0\.1:\d+:127\.0\.0\.1:\d+", replacement, unit_text)
    if count == 0:
        raise ValueError("No -L loopback forward found in mobilesci-literature-tunnel.service")
    return updated


def patch_nginx_for_native_literature(nginx_text):
    """Redirect legacy /deepxiv URLs into /mobilesci/literature while keeping all other routes."""
    redirect_block = (
        " # Legacy DeepXiv bookmarks redirect seamlessly into MobileSci's native reading studio.\n"
        " location ~ ^/deepxiv/abs/([^/?#]+)$ { return 301 /mobilesci/literature/$1$is_args$args; }\n"
        " location = /deepxiv/library { return 301 /mobilesci/literature/library$is_args$args; }\n"
        " location = /deepxiv { return 301 /mobilesci/literature$is_args$args; }\n"
        " location = /deepxiv/ { return 301 /mobilesci/literature$is_args$args; }\n"
        " location ~ ^/abs/([^/?#]+)$ { return 301 /mobilesci/literature/$1$is_args$args; }\n"
        " location = /library { return 301 /mobilesci/literature/library$is_args$args; }\n"
        " location = /library/ { return 301 /mobilesci/literature/library$is_args$args; }\n"
    )
    lines = nginx_text.splitlines()
    out = []
    skip_depth = 0
    inserted = False
    for line in lines:
        stripped = line.strip()
        if skip_depth > 0:
            skip_depth += line.count("{") - line.count("}")
            if skip_depth < 0:
                skip_depth = 0
            continue
        if stripped.startswith((
            "location ~ ^/(abs(?:/|$)|library(?:/|$))",
            "location = /deepxiv ",
            "location = /deepxiv/_next/",
            "location /deepxiv/ ",
            "location ~ ^/(api/(papers(?:/|$)|auth/(openresearch/",
        )):
            if not inserted:
                out.append(redirect_block.rstrip("\n"))
                inserted = True
            depth = line.count("{") - line.count("}")
            if depth > 0:
                skip_depth = depth
            continue
        out.append(line)
    if not inserted:
        anchor = " location /api/ {"
        idx = next((i for i, l in enumerate(out) if l.startswith(anchor.strip()) or l.startswith(anchor)), None)
        if idx is None:
            raise ValueError("Unable to locate insertion point in nginx.conf")
        out.insert(idx, redirect_block.rstrip("\n"))
    return "\n".join(out) + ("\n" if nginx_text.endswith("\n") else "")


def collect_migrations():
    migrations = sorted((ROOT / "packages/deepxiv/db/migrations").glob("*.sql"))
    if not migrations:
        raise ValueError("No SQL migrations found in packages/deepxiv/db/migrations")
    return migrations


def build_bundle(out_dir, tag):
    out_dir = pathlib.Path(out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    image = f"{DEFAULT_IMAGE_PREFIX}:{tag}"
    run([
        "docker", "build", "--platform", "linux/amd64",
        "-t", image,
        str(ROOT / "packages/deepxiv"),
    ])
    arch = subprocess.check_output(
        ["docker", "image", "inspect", image, "--format", "{{.Architecture}}"],
        text=True,
    ).strip()
    if arch != "amd64":
        raise ValueError(f"Expected linux/amd64 image, got {arch}")
    tar_path = out_dir / "deepxiv-api-image.tar"
    run(["docker", "save", "-o", str(tar_path), image])
    (out_dir / "deepxiv-api-image-name").write_text(image + "\n", encoding="utf-8")
    shutil.copy2(ROOT / "scripts/deploy/literature-server.py", out_dir / "literature-server.py")
    mig_dir = out_dir / "migrations"
    if mig_dir.exists():
        shutil.rmtree(mig_dir)
    mig_dir.mkdir(parents=True)
    for migration in collect_migrations():
        shutil.copy2(migration, mig_dir / migration.name)
    return image, tar_path


def deploy(args):
    work = pathlib.Path(tempfile.mkdtemp(prefix="mobilesci-deepxiv-deploy-"))
    try:
        image, _ = build_bundle(work, args.tag)
        if args.prepare_only:
            target = ROOT / ".mobilesci-run" / f"deepxiv-{args.tag}"
            if target.exists():
                shutil.rmtree(target)
            shutil.copytree(work, target)
            print(f"Prepared native DeepXiv bundle: {target} ({image})")
            return
        core = ssh_cmd(args.core_ssh)
        peer = ssh_cmd(args.peer_ssh, proxy_jump=args.proxy_jump)
        scp_peer = scp_cmd(proxy_jump=args.proxy_jump)

        secret_and_pub = json.loads(subprocess.check_output(core + [
            "python3 -c " + shlex.quote(
                "import json,pathlib,secrets;"
                "env_p=pathlib.Path('/opt/mobilesci/state/.env');"
                "lines=env_p.read_text().splitlines();"
                "kv=dict(x.split('=',1) for x in lines if '=' in x and not x.strip().startswith('#'));"
                "sec=kv.get('LITERATURE_INTERNAL_SECRET','');"
                "updated=False;"
                "\n"
                "if len(sec)<32:\n"
                " sec=secrets.token_hex(32)\n"
                " out=[]\n"
                " for l in lines:\n"
                "  if l.startswith('LITERATURE_INTERNAL_SECRET='):\n"
                "   out.append('LITERATURE_INTERNAL_SECRET='+sec); updated=True\n"
                "  else: out.append(l)\n"
                " if not updated: out.append('LITERATURE_INTERNAL_SECRET='+sec)\n"
                " env_p.write_text('\\n'.join(out)+'\\n'); env_p.chmod(0o600)\n"
                "pub=pathlib.Path('/opt/mobilesci/state/literature-tunnel.pub').read_text().strip();"
                "print(json.dumps({'publicKey':pub,'literatureInternalSecret':sec}))"
            )
        ], text=True))
        peer_json = work / "peer.json"
        peer_json.write_text(json.dumps(secret_and_pub), encoding="utf-8")
        peer_json.chmod(0o600)

        remote = f".mobilesci-peer-upload/deepxiv-{args.tag}"
        run(peer + [f"umask 077; mkdir -p {shlex.quote(remote)}/migrations"])
        for name in ("literature-server.py", "deepxiv-api-image.tar", "deepxiv-api-image-name", "peer.json"):
            run(scp_peer + [str(work / name), f"{args.peer_ssh}:{remote}/{name}"])
        for mig in sorted((work / "migrations").glob("*.sql")):
            run(scp_peer + [str(mig), f"{args.peer_ssh}:{remote}/migrations/{mig.name}"])
        run(peer + [f"sudo -n python3 {shlex.quote(remote)}/literature-server.py"])
        print("Native DeepXiv API deployed and healthy on peer loopback 3005.")
    finally:
        shutil.rmtree(work, ignore_errors=True)


def main():
    parser = argparse.ArgumentParser(description="Build and deploy native packages/deepxiv API to the literature host.")
    parser.add_argument("--core-ssh", default=DEFAULT_CORE)
    parser.add_argument("--peer-ssh", default=DEFAULT_PEER)
    parser.add_argument("--proxy-jump", default=DEFAULT_PROXY_JUMP)
    parser.add_argument("--tag", default="20261228b")
    parser.add_argument("--prepare-only", action="store_true")
    args = parser.parse_args()
    deploy(args)


if __name__ == "__main__":
    main()
