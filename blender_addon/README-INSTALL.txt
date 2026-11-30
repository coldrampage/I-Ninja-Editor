I-Ninja Blender add-on 1.3.19 (Step 216 1024 texture support)

Close Blender. Back up the installed export_inimodel.py. Replace it with this
export_inimodel.py and copy/merge the complete templates folder beside it.
Restart Blender.

The add-on version is 1.3.19. Before installing, disable/remove older duplicate I-Ninja exporter copies so Blender cannot continue running a stale module. Do not remove MMD Tools. The Mayano PMX conversion path requires Blender
4.2+ and the MMD Tools extension to be enabled. MMD Tools v4.x is the supported
branch for Blender 4.2+ (including Blender 4.5).

MMD Tools import compatibility (Step 202):
- Detects the enabled MMD Tools module from Blender's add-on preferences.
- Imports the PMX parser through either the legacy mmd_tools.core.pmx module or
  the Extensions namespace bl_ext.<repository>.mmd_tools.core.pmx.
- Keeps the Blender operator call as bpy.ops.mmd_tools.import_model.
- Writes the resolved module name to the conversion report as mmdToolsModule.

Atlas material-slot correction (Step 203):
- Converts importer-owned object-linked slots to mesh-data-linked slots.
- Installs the three atlas page materials in the mesh datablock.
- Validates slot count, material identity, and that polygons use all expected
  atlas page indices.

Strict atlas export binding (Step 204):
- For the MMD-atlas mesh, the exporter resolves polygon material indices
  through the original mesh datablock's validated DATA-linked material slots.
- It does not rely on evaluated Object.material_slots wrappers for this mesh.
- It does not silently replace an unresolved MMD atlas page with the shared
  I-Ninja Default material. It stops with a diagnostic identifying the slot or
  polygon page that could not be resolved.
- Checks evaluated polygon topology and atlas page indices before serializing.
- Records atlasMaterialBindings in the conversion report.
- Retains the final read-back guard: three atlas pages must serialize as three
  material records with three unique diffuse textures.

The templates folder must remain adjacent to export_inimodel.py:
  scripts/addons/export_inimodel.py
  scripts/addons/templates/Ninja-Player-Rig-46.inirit
  scripts/addons/templates/Mayano-MMD-Bone-Map.json


Explicit post-fit game-facing correction (Step 208):
- Keeps PMX landmark fitting at zero yaw so source left/right landmarks align
  with the matching Ninja bones.
- For Mayano-chibi, pins the effective correction to 180 degrees in Python
  code rather than silently accepting a stale JSON profile value.
- After the mesh is fitted into Ninja armature-local space, applies a separate
  180-degree mesh-data rotation around the Ninja pelvis (bone index 2).
- Aborts conversion if the facing helper does not report exactly 180 degrees.
- Writes converterVersion, converterModulePath, profileMapPath, and the profile's
  configured facing value to the conversion report, so duplicate/stale installs
  can be identified.
- Swaps the paired left/right Ninja skin influences at weight-transfer time so
  the rotated mesh continues to deform on the correct side.
- Records gameFacingCorrectionDegrees and gameFacingPivot in the conversion
  report.
- Retains the Step 206 game UV convention: U unchanged, V written as 1-v.

For this version, install v1.3.19, restart Blender, and export a fresh .inichar.
Do not reuse an earlier character bundle. In the new conversion report, check
that converterVersion is 1.3.19, gameFacingCorrectionDegrees is 180.0, and
gameFacingPivot.degrees is 180.0. converterModulePath identifies the exact
Python module Blender executed.

Mayano-chibi face texture bake (Step 211):
- Eyebrow texture alpha is composited over the face-skin colour; transparent
  brow texels become skin instead of relying on native cutout rendering.
- The cheek texture's white background is treated as neutral for a multiply-
  style blush bake. Both face-detail atlas outputs are fully opaque.
- The mouth texture is left unchanged. Its dominant base colour matches the
  face texture's base skin colour.
- The conversion report records the treatment and face-skin reference.

For this face fix, install v1.3.19 and export a fresh .inichar. Do not reuse an
earlier character bundle. Confirm the new conversion report contains
faceDetailTreatments with alpha-over-skin and multiply-over-skin entries.


Texture size limit (Step 216):
- .inimodel, .inichar and .inilevel share a 4–1024 pixel power-of-two TGA limit.
- The Mayano PMX converter now generates 1024×1024 diffuse atlas pages.
- Textures are exported as uncompressed 32-bit true-colour TGA.
- 2048 and 4096 in-game tests caused crashes in multiple tested combinations;
  1024 is the established conservative ceiling.
