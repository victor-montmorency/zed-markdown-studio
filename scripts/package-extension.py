"""Package a compiled Zed extension; requires Python 3.11+ on the build machine."""

import argparse
from pathlib import Path
import tomllib
from zipfile import ZIP_DEFLATED, ZipFile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--licenses", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, default=Path("target/release-assets"))
    args = parser.parse_args()
    repo = Path(__file__).resolve().parent.parent
    extension = repo / "extension"
    manifest_text = (extension / "extension.toml").read_text()
    manifest = tomllib.loads(manifest_text)
    cargo = tomllib.loads((extension / "Cargo.toml").read_text())
    lock = tomllib.loads((extension / "Cargo.lock").read_text())
    api_version, = [p["version"] for p in lock["package"] if p["name"] == "zed_extension_api"]
    if "lib" in manifest:
        raise ValueError("Update the packager to handle the manifest's explicit [lib] section")
    if manifest["version"] != cargo["package"]["version"]:
        raise ValueError("Extension manifest and Cargo versions must match")
    wasm = extension / "target/wasm32-wasip2/release" / (
        cargo["package"]["name"].replace("-", "_") + ".wasm"
    )
    # wasm32-wasip2 produces a component, ready for Zed to load directly.
    if wasm.read_bytes()[:8] != b"\x00asm\x0d\x00\x01\x00":
        raise ValueError("Expected a WebAssembly component built for wasm32-wasip2")
    licenses = args.licenses.read_text()
    # Zed's dev installer builds when it sees lib.kind = "Rust" or Cargo.toml.
    # Zed detects the compiled extension.wasm when it loads the installed folder.
    manifest_text += f'\n[lib]\nversion = "{api_version}"\n'
    args.output_dir.mkdir(parents=True, exist_ok=True)
    archive = args.output_dir / "markdown-studio-zed.zip"
    # Files sit at the root of the archive: extractors already create a folder
    # named after the ZIP, and a top-level folder inside it would nest twice.
    with ZipFile(archive, "w", ZIP_DEFLATED) as package:
        package.writestr("extension.toml", manifest_text)
        package.write(wasm, "extension.wasm")
        package.write(repo / "LICENSE", "LICENSE")
        package.writestr("THIRD_PARTY_LICENSES", licenses)
        package.write(repo / "INSTALL.md", "INSTALL.md")
    print(archive)


if __name__ == "__main__":
    main()
