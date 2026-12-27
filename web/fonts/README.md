# Fonts and icons

`inter-variable.woff2` in the source tree is the offline Inter variable font from
[Google Fonts](https://github.com/google/fonts/tree/main/ofl/inter), retrieved
2026-11-11, losslessly repackaged as WOFF2 with FontTools. The upstream filename
is `Inter[opsz,wght].ttf`. It is redistributed
under the SIL Open Font License in `OFL.txt`. The page self-hosts it and makes no
runtime requests to Google Fonts. The favicon reuses ScummBench's existing
branding asset.

The public build and development preview use the same Google Fonts Latin
subsets as ScummWEB revision `9732e0b03ef7a32313010f6344e169d828941aa9`.
Inter v21 replaces the offline copy in the build output. Space Grotesk
v22 Latin and Latin Extended ship as standalone WOFF2 files in the same immutable CDN bundle as the stylesheet. Both
fonts use the SIL Open Font License. See `OFL.txt` and `SPACE-GROTESK-OFL.txt`.

The navigation wordmark uses ScummWEB's published logo for its green prefix
and a ScummBench-specific vector suffix. The inline carousel and gallery
controls use Lucide and Feather icons. See `LUCIDE-LICENSE.txt`.
