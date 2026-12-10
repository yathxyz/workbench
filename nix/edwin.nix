# The Workbench-only Scheme entry points report a condition in the unhosted runtimes we package.
# Deployments can still serve an independently packaged, daemon-matched /edwin/ unchanged.
{
  lib,
  applyPatches,
  nodejs,
  edwin,
  system,
}:
let
  upstream = edwin.packages.${system};
  src = applyPatches {
    name = "edwin-workbench-source";
    inherit (upstream.edwind) src;
    patches = [ ./edwin-workbench.patch ];
  };
  # The hash of the source actually installed, in both the wrapper and passthru (edwind R15.14).
  build = builtins.substring 11 32 (toString src);
in
{
  edwind = upstream.edwind.overrideAttrs (old: {
    inherit src;
    passthru = old.passthru // { inherit build; };
    installPhase = lib.replaceStrings [ upstream.edwind.build ] [ build ] old.installPhase;
  });

  edwin-web = upstream.edwin-web.overrideAttrs (old: {
    buildCommand = old.buildCommand + ''
      ${nodejs}/bin/node ${edwin}/tools/strip.mts "$out/src" ${src}/src/editor-prims.ts
    '';
  });
}
