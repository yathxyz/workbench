# The vendor and test derivations don't run the app bundler. Don't make importNpmLock
# fetch esbuild and all of its optional platform binaries for them (see web.nix).
{ lib, importNpmLock }:
let
  manifest = lib.importJSON ../tools/package.json;
  lock = lib.importJSON ../tools/package-lock.json;
  withoutBundler = pkg: pkg // { devDependencies = removeAttrs pkg.devDependencies [ "esbuild" ]; };
  bundler = lock.packages."node_modules/esbuild";
  binaries = map (name: "node_modules/${name}") (builtins.attrNames bundler.optionalDependencies);
in
importNpmLock {
  package = withoutBundler manifest;
  packageLock = lock // {
    packages = removeAttrs lock.packages ([ "node_modules/esbuild" ] ++ binaries) // {
      "" = withoutBundler lock.packages."";
    };
  };
}
