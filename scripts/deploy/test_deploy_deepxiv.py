import importlib.util
import pathlib
import unittest

SCRIPT = pathlib.Path(__file__).with_name("deploy-deepxiv.py")
spec = importlib.util.spec_from_file_location("deploy_deepxiv", SCRIPT)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


class DeployDeepXivTests(unittest.TestCase):
    def test_patch_tunnel_unit_updates_forward_port(self):
        unit = (
            "ExecStart=/usr/bin/ssh -NT -L 127.0.0.1:3005:127.0.0.1:3007 "
            "-R 127.0.0.1:15301:127.0.0.1:20281 ubuntu@81.70.174.140\n"
        )
        updated = mod.patch_tunnel_unit(unit, remote_port=3005, local_port=3005)
        self.assertIn("-L 127.0.0.1:3005:127.0.0.1:3005", updated)
        self.assertNotIn("127.0.0.1:3007", updated)

    def test_patch_nginx_redirects_deepxiv_and_preserves_other_routes(self):
        sample = """server {
 listen 20281;
 location /mobilesci/ { alias /usr/share/nginx/html/; }
 location ~ ^/(abs(?:/|$)|library(?:/|$)) { return 308 /deepxiv$request_uri; }
 location = /deepxiv { return 308 /deepxiv/; }
 location /deepxiv/ {
  proxy_pass http://127.0.0.1:3005;
 }
 location ~ ^/(api/(papers(?:/|$)|auth/(openresearch/|login$|register$|me$|logout$)|notes(?:/|$)|library(?:/|$)|comments(?:/|$)|researchers(?:/|$)|serve-pdf/|chat$)) { proxy_pass http://127.0.0.1:3005; }
 location /api/ { proxy_pass http://127.0.0.1:5300; }
 location /cmccrouter/ { proxy_pass http://127.0.0.1:4000/; }
}
"""
        patched = mod.patch_nginx_for_native_literature(sample)
        self.assertIn("return 301 /mobilesci/literature/$1$is_args$args;", patched)
        self.assertIn("return 301 /mobilesci/literature/library$is_args$args;", patched)
        self.assertIn("location /cmccrouter/", patched)
        self.assertIn("location /api/ { proxy_pass http://127.0.0.1:5300; }", patched)
        self.assertNotIn("proxy_pass http://127.0.0.1:3005", patched)


if __name__ == "__main__":
    unittest.main()
