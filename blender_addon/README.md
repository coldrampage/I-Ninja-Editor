# I-Ninja Blender Model, Rigged Character and Level Exporter

`export_inimodel.py` is a Blender 3.6+ add-on. Install it through **Edit → Preferences → Add-ons → Install from Disk**, select this file, enable it, then use the I-Ninja entries under **File → Import** and **File → Export**.

## Rigged playable characters (first-stage interchange)

The add-on includes the upright Blender Z-up retail player skeleton template v2 at `templates/Ninja-Player-Rig-46.inirit`. New projects should import this template. Existing `.blend` files using the legacy v1 template remain exportable if the armature object and rest bones are unchanged; their resulting `.inichar` is tagged v1 and the editor corrects its old sideways geometry orientation during native build.

In Blender, choose **File → Import → I-Ninja Player Rig Template (.inirit)** and select that file. It creates the exact 46-bone main-player armature extracted from `09.vol / 9-95.LCS`. Duplicate native finger-bone names are given unique Blender display names; each bone retains its original game bone name and stable numeric index as custom properties.

Rig and weight the custom character to that imported armature. Keep the armature object at location `(0,0,0)`, rotation `(0,0,0)` and scale `(1,1,1)`. Do not edit the armature's Rest Position, rename/reparent bones, or change the template hierarchy. Model the character in the template's game-unit scale (1 Blender unit = 1 I-Ninja game unit). The v2 supplied template is upright in Blender Z-up and exports vertices in the game's Y-up coordinates. The older v1 template was accidentally sideways; the editor automatically rotates existing v1 `.inichar` geometry during the native build, so those bundles do not need to be re-exported.

For the first exporter version:

- Every mesh vertex must have at least one and at most **three** non-zero bone influences in the exported file. The export dialog enables **Limit to 3 strongest influences** by default: when a vertex has more than three weights, the exporter keeps the three largest weights and renormalises the retained weights to sum to 1.0. This changes only the exported data; it does not edit Blender's vertex groups. Disable the option to make any vertex with more than three influences a clear export error.
- Use vertex groups named exactly after the imported Blender bone names. The exporter maps these back to original game bone indices.
- Each character mesh must have exactly one Armature modifier targeting the imported template armature. Other modifiers are not supported by the rigged-character exporter; apply topology-changing modifiers before binding/weighting.
- Keep mesh topology unchanged by modifiers during export. Apply or remove subdivision, remesh, mirror and other topology-changing modifiers first.
- At least one active UV map is recommended. The first Principled BSDF Base Color image per material is exported as a 32-bit TGA, subject to the add-on's power-of-two 4–1024 pixel texture limit.
- Export with **File → Export → I-Ninja Rigged Character (.inichar)**. The output stores skinned geometry, bone indices/weights, materials and textures in a ZIP_STORED bundle.

The editor can import `.inichar`, validate its template fingerprint, 46-bone hierarchy/rest matrices, unit scale, vertex weights, mesh indices and textures, and save it inside the project. **This is currently an interchange/preflight milestone only:** native game ModelEx/skin/skeleton resource serialization and animation-resource integration are not yet implemented. Importing a `.inichar` does not yet replace the playable character in an in-game build. The existing tested Twikki profile remains the supported game-build option. A separate 44-bone eyeball-rider template is also not yet supplied.

### Weight limiting (Step 181)

Blender automatic weights commonly assign four or more influences to some vertices. The retail PC-character interchange version 1 permits at most three non-zero influences per vertex. The exporter therefore defaults to **Limit to 3 strongest influences**: it sorts each vertex's valid weights by descending weight (stable game bone index breaks ties), retains the strongest three, and renormalises those retained values. The fourth serialized index/weight slot remains zero-filled. The operation is applied to the export copy only; Blender vertex groups are not modified. The export summary reports how many vertices were reduced. Disable the checkbox for strict validation when you prefer to clean weights manually.

For manual cleanup in Blender, a **Weight Paint → Weights → Limit Total** operation set to 3 is also suitable, but it modifies the mesh's stored weights, so save a separate copy first.

## Material custom properties

On a Blender material, add these custom properties:

- `ininja_alpha_mode`: `OPAQUE`, `MASK`, or `BLEND`
- `ininja_blend_mode`: `normal`, `additive`, or `subtractive`
- `ininja_alpha_cutoff`: number between 0 and 1

The exporter reads one image connected to the Principled BSDF Base Color input. The image must be 4–1024 pixels in each dimension and power-of-two; it is exported as a 32-bit TGA. Source alpha is preserved where available; RGB textures receive a fully opaque alpha channel. The add-on writes the uncompressed BGRA TGA bytes directly, so the output remains 32-bit regardless of the active scene render output settings. sRGB colour textures are converted from Blender scene-linear pixel values back to sRGB; Non-Color textures are kept unchanged.

The export dialog stores model-level collision metadata for the later native collision writer. Box and sphere metadata currently get a wireframe preview. `capsule` and `mesh` are retained as metadata only.

See `../CUSTOM-MODELS.md` for the data contract, editor steps and next implementation milestones.

## Level collision material tags

The level-export panel includes the 21 named raw-tag presets from the in-game debug text viewer plus a custom numeric field. Tags are assigned to selected collision faces through the `ininja_collision_tag` FACE INT attribute. The strings are debug labels; they do not assert friction or physics beyond what has been tested in-game. See `COLLISION-MATERIAL-TAG-REFERENCE.md` for the full list and the unknown meaning of the `0x0100` variants.


### Rig template import verification (Step 180)

The importer constructs each bone from the retail armature-space matrix axes (local +Y head-to-tail, local +Z roll) and validates the resulting Blender `Bone.matrix_local` in Blender's native matrix convention. The bundled template's preview tails now align with those same rest axes.

To run the live importer check from the editor source directory with Blender 3.6 or newer:

```bash
blender --background --python tests/blender-rig-template-runtime-smoke.py
```

The test imports the bundled 46-bone armature and checks all 46 rest matrices.


## Latest MMD converter patch

The Mayano MMD conversion path is at add-on version 1.3.19. Step 211 bakes Mayano eyebrow alpha over the face-skin colour and treats the white-background cheek texture as a multiplicative blush overlay, keeping the exported native materials OPAQUE. The Step 208 180-degree facing correction, Step 206 native game V-coordinate flip and Step 209 native bone pairing remain enabled. See `MMD-MAYANO-CONVERTER.md` for details.


## Step 209 (v1.3.17)

Repeated left/right finger-bone pairing now uses the rig template native bone identity rather than Blender display names that include `[bone N]` suffixes.


## Step 211 (v1.3.18)

The supplied Mayano-chibi eyebrow texture contains real RGBA transparency, but the native custom-player renderer path only accepts OPAQUE material records. The atlas baker now composites eyebrow pixels over the face texture's sampled skin colour and writes the result with alpha 1.0. The cheek texture has no transparent pixels; its white background is treated as neutral in a multiplicative blush bake over the same face-skin reference. These are texture bakes, not new runtime blend-mode dependencies. The mouth material is not modified.


## Step 216 (v1.3.19) — 1024 texture support

The common texture writer now accepts power-of-two textures from 4×4 through 1024×1024. This shared path is used by `.inimodel`, `.inichar` and `.inilevel` material exports, and writes uncompressed 32-bit true-colour TGA. The Mayano PMX atlas converter now creates 1024×1024 pages (up to four source materials per page), improving detail compared with the previous 512×512 atlases.

The 1024 ceiling follows the user's successful in-game tests of both 256-colour and 32-bit 1024×1024 replacements. Larger tests at 2048 and 4096 caused runtime crashes in several tested combinations, so the add-on deliberately caps exported textures at 1024.
