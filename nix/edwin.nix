{ edwin, system }:
let
  upstream = edwin.packages.${system};
in
{
  # Use Edwin's source, wrapper and R15.14 build identity as shipped.
  inherit (upstream) edwind;

  edwin-web = upstream.edwin-web.overrideAttrs (old: {
    buildCommand = old.buildCommand + ''
      # The stock console uses origin-root /edit and origin-only layout and recovery keys.
      # Workbench also serves it under path-prefixed, independently routed mounts.
      chmod u+w "$out/index.html"
      patch --fuzz=0 "$out/index.html" ${./edwin-console.patch}
      chmod 444 "$out/index.html"
    '';
  });
}
