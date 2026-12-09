# vendor.js (global `V`) and xterm.css, bundled from the pinned npm lock in tools/.
# Install scripts never run, and the bundler is nixpkgs esbuild, built from source.
{
  lib,
  stdenv,
  nodejs,
  esbuild,
  importNpmLock,
}:
stdenv.mkDerivation {
  pname = "workbench-vendor";
  version = (lib.importJSON ../tools/package.json).version;

  src = lib.fileset.toSource {
    root = ../tools;
    fileset = lib.fileset.unions [
      ../tools/package.json
      ../tools/package-lock.json
      ../tools/vendor-entry.js
    ];
  };

  npmDeps = importNpmLock {
    package = lib.importJSON ../tools/package.json;
    packageLock = lib.importJSON ../tools/package-lock.json;
  };
  npmFlags = [ "--ignore-scripts" ];

  nativeBuildInputs = [
    nodejs
    importNpmLock.npmConfigHook
    esbuild
  ];

  buildPhase = ''
    runHook preBuild
    # xterm 5.5 schedules a scroll sync at open (timer) and at reset (RAF). Neither is
    # cancelled on disposal. The viewport is a Disposable; don't consult its former
    # renderer once the terminal is gone. Patch the JS entry that esbuild actually reads.
    substituteInPlace node_modules/@xterm/xterm/lib/xterm.js \
      --replace-fail 'syncScrollArea(e=!1){' 'syncScrollArea(e=!1){if(this._isDisposed)return;'
    esbuild vendor-entry.js --bundle --minify --format=iife --global-name=V --outfile=vendor.js
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    install -Dm444 vendor.js $out/vendor.js
    install -Dm444 node_modules/@xterm/xterm/css/xterm.css $out/xterm.css
    runHook postInstall
  '';
}
