bl_info = {
    "name": "I-Ninja Editor Model and Level Exporter",
    "author": "I-Ninja Editor contributors",
    "version": (1, 3, 19),
    "blender": (3, 6, 0),
    "location": "File > Import / Export > I-Ninja",
    "description": "Import MMD characters and export I-Ninja models, characters and levels",
    "category": "Import-Export",
}


# Per-vertex Skin palette joints found in retail 09.vol / 9-95.LCS. Other
# entries in the 46-bone rig are skeleton roots, rigid-part joints, weapon or
# movement/control helpers; keep them in the armature but exclude them from
# Blender automatic skin weighting.
ININJA_NINJA_SKIN_BONE_INDICES = frozenset((
    2, 3, 4, 5, 6, 7, 8, 10, 11,
    15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27,
    30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40,
))

# MMD Tools stores non-skin metadata in vertex groups. These are not PMX
# deform bones and must not be included in the I-Ninja weight transfer.
# mmd_edge_scale stores MMD outline width; mmd_vertex_order preserves source
# vertex ordering for PMX round-trips. Both are intentionally discarded when
# converting to .inichar. Keep this allow-list narrow so unknown weighted
# groups still produce a useful error instead of silently losing deformation.
ININJA_MMD_NON_DEFORM_VERTEX_GROUPS = frozenset((
    "mmd_edge_scale",
    "mmd_vertex_order",
))

import bpy
import json
import math
import struct
import zipfile
import hashlib
from pathlib import Path
from bpy.props import BoolProperty, EnumProperty, FloatProperty, IntProperty, StringProperty
from bpy_extras.io_utils import ExportHelper, ImportHelper


# Retail Ninja's custom-player renderer has four native skinned mesh slots.
# Each converted triangle is emitted as a short independent strip with
# degenerate connectors; 65,535 is the strict post-expansion index limit.
ININJA_NATIVE_SKIN_PART_LIMIT = 4
ININJA_NATIVE_STRIP_INDEX_LIMIT = 65535

# Step 215 established 1024x1024 as the conservative in-game texture ceiling.
# All interchange formats share _material_record() -> _save_tga(), so keep the
# limit centralised and consistent across .inimodel, .inichar and .inilevel.
ININJA_TEXTURE_MIN_DIMENSION = 4
ININJA_TEXTURE_MAX_DIMENSION = 1024


def _game_vec(v):
    # Blender Z-up -> I-Ninja/editor Y-up. The editor's level root supplies the
    # game's handedness mirror, so this mapping itself remains orientation-safe.
    return (float(v.x), float(v.z), float(-v.y))


def _inichar_game_uv(uv):
    """Convert Blender UVs to the native I-Ninja character texture convention.

    Blender's UV V axis is opposite to the native PC character renderer's
    convention. Keep source UVs and atlas pixels untouched in Blender; invert V
    only in the serialized .inichar vertex stream (U is preserved).
    """
    return (float(uv[0]), 1.0 - float(uv[1]))


def _socket_value(node, name, fallback):
    socket = node.inputs.get(name) if node else None
    if socket is None:
        return fallback
    try:
        return tuple(socket.default_value) if hasattr(socket.default_value, "__len__") else float(socket.default_value)
    except Exception:
        return fallback


def _base_colour_and_image(material):
    base = (1.0, 1.0, 1.0, 1.0)
    image = None
    if material and material.use_nodes and material.node_tree:
        principled = next((n for n in material.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
        if principled:
            c = _socket_value(principled, "Base Color", base)
            if isinstance(c, tuple) and len(c) >= 4:
                base = tuple(float(x) for x in c[:4])
            alpha = _socket_value(principled, "Alpha", base[3])
            if isinstance(alpha, (float, int)):
                base = (base[0], base[1], base[2], float(alpha))
            socket = principled.inputs.get("Base Color")
            if socket:
                link = next((x for x in material.node_tree.links if x.to_socket == socket and x.from_node.type == "TEX_IMAGE"), None)
                if link:
                    image = link.from_node.image
    return base, image


def _rgba_pixel_data(image):
    """Return Blender image pixels as RGBA floats for an alpha-enabled image.

    Image.pixels is normally exposed as RGBA even when the source file was RGB,
    but account for other channel layouts so generated/loaded images are handled
    consistently across Blender versions.
    """
    width, height = int(image.size[0]), int(image.size[1])
    pixel_count = width * height
    pixels = list(image.pixels[:])
    if pixel_count <= 0 or not pixels or len(pixels) % pixel_count:
        raise RuntimeError("Texture '%s' has no readable pixel data." % image.name)

    stride = len(pixels) // pixel_count
    if stride not in (1, 2, 3, 4):
        raise RuntimeError("Texture '%s' has an unsupported %d-channel pixel buffer." % (image.name, stride))

    channels = int(getattr(image, "channels", stride) or stride)
    rgba = []
    for offset in range(0, len(pixels), stride):
        sample = pixels[offset:offset + stride]
        if stride == 1:
            red = green = blue = sample[0]
            alpha = 1.0
        elif stride == 2:
            red = green = blue = sample[0]
            alpha = sample[1]
        elif stride == 3:
            red, green, blue = sample
            alpha = 1.0
        else:
            red, green, blue, alpha = sample
            # Some Blender image sources expose a four-float pixel buffer while
            # reporting only three stored channels. Do not treat an undefined
            # fourth component as meaningful transparency in that case.
            if channels < 4:
                alpha = 1.0
        rgba.extend((red, green, blue, alpha))
    return rgba


def _save_tga(image, path):
    width, height = int(image.size[0]), int(image.size[1])
    if (width < ININJA_TEXTURE_MIN_DIMENSION or height < ININJA_TEXTURE_MIN_DIMENSION
            or width > ININJA_TEXTURE_MAX_DIMENSION or height > ININJA_TEXTURE_MAX_DIMENSION
            or width & (width - 1) or height & (height - 1)):
        raise RuntimeError(
            "Texture '%s' is %dx%d; I-Ninja textures must be power-of-two and %d–%d pixels."
            % (image.name, width, height, ININJA_TEXTURE_MIN_DIMENSION, ININJA_TEXTURE_MAX_DIMENSION)
        )

    # Do not ask Blender's image writer to choose TGA channel depth. That choice
    # can follow the active scene's output settings, which may be RGB (24-bit)
    # even when this Image has an alpha buffer. Write the uncompressed
    # 32-bit true-colour TGA directly instead. Blender's pixel buffer is
    # bottom-left-origin, matching the game's TGA convention (descriptor 0).
    rgba = _rgba_pixel_data(image)
    expected_values = width * height * 4
    if len(rgba) != expected_values:
        raise RuntimeError("Texture '%s' returned %d RGBA values; expected %d." %
                           (image.name, len(rgba), expected_values))

    # Blender stores image buffers in scene-linear space. Convert common sRGB
    # colour textures back to sRGB byte values; leave Non-Color/data textures
    # untouched. Other named colour spaces are kept as their linear buffer data
    # rather than applying an unknown transform.
    colour_space = str(getattr(getattr(image, "colorspace_settings", None), "name", ""))
    encode_srgb = "srgb" in colour_space.lower()

    def to_byte(value):
        value = max(0.0, min(1.0, float(value)))
        return max(0, min(255, int(round(value * 255.0))))

    def linear_to_srgb(value):
        value = max(0.0, min(1.0, float(value)))
        if value <= 0.0031308:
            return 12.92 * value
        return 1.055 * (value ** (1.0 / 2.4)) - 0.055

    header = bytearray(18)
    header[2] = 2  # uncompressed true-colour TGA
    struct.pack_into("<HH", header, 12, width, height)
    header[16] = 32  # 8 bits each: blue, green, red, alpha
    header[17] = 0   # bottom-left origin, matching the editor/game TGA writer

    output = bytearray(header)
    for offset in range(0, expected_values, 4):
        red, green, blue, alpha = rgba[offset:offset + 4]
        if encode_srgb:
            red, green, blue = linear_to_srgb(red), linear_to_srgb(green), linear_to_srgb(blue)
        output.extend((to_byte(blue), to_byte(green), to_byte(red), to_byte(alpha)))

    data = bytes(output)
    if len(data) != 18 + width * height * 4 or data[2] != 2 or data[16] != 32:
        raise RuntimeError("Could not construct a valid 32-bit TGA for '%s'." % image.name)
    path.write_bytes(data)
    return data


def _ininja_max_source_triangles_per_part(double_sided=False):
    """Maximum source triangles whose final native triangle strip fits u16 indices."""
    # makeStrip emits three initial indices and five more per subsequent
    # triangle: 5 * rendered_triangles - 2. Double-sided materials emit two
    # render triangles for each source triangle before this conversion.
    max_render_triangles = (ININJA_NATIVE_STRIP_INDEX_LIMIT + 2) // 5
    sidedness_factor = 2 if bool(double_sided) else 1
    return max(1, max_render_triangles // sidedness_factor)


def _ininja_split_indexed_triangles(vertices, indices, double_sided=False):
    """Yield compact (vertices, triangle_indices) chunks safe for native strips.

    Vertices are re-indexed per chunk, so only vertices actually referenced by
    that chunk are copied. Material, UV, normal and skin data remain attached to
    each original vertex record.
    """
    if len(indices) % 3:
        raise RuntimeError("The character exporter received an index group that is not a complete triangle list.")
    max_triangles = _ininja_max_source_triangles_per_part(double_sided)
    total_triangles = len(indices) // 3
    for first_triangle in range(0, total_triangles, max_triangles):
        end_triangle = min(total_triangles, first_triangle + max_triangles)
        source_indices = indices[first_triangle * 3:end_triangle * 3]
        local_vertices = []
        local_indices = []
        source_to_local = {}
        for source_index in source_indices:
            source_index = int(source_index)
            if source_index < 0 or source_index >= len(vertices):
                raise RuntimeError("The character exporter found a triangle index outside its material vertex table.")
            local_index = source_to_local.get(source_index)
            if local_index is None:
                local_index = len(local_vertices)
                if local_index >= ININJA_NATIVE_STRIP_INDEX_LIMIT:
                    raise RuntimeError("A split character part still exceeds the native 65,535-vertex limit.")
                source_to_local[source_index] = local_index
                local_vertices.append(vertices[source_index])
            local_indices.append(local_index)
        render_triangles = (len(local_indices) // 3) * (2 if bool(double_sided) else 1)
        native_strip_indices = 3 if render_triangles == 1 else 5 * render_triangles - 2
        if native_strip_indices > ININJA_NATIVE_STRIP_INDEX_LIMIT:
            raise RuntimeError("Internal character partition error: a native strip still exceeds 65,535 indices.")
        yield local_vertices, local_indices


def _mmd_converter_material_page_layout(materials, materials_per_page=4):
    """Pack materials into atlas pages without mixing single/double-sided state.

    Blender's Material.use_backface_culling is the authoritative setting users
    see in Blender. A page contains at most four source materials, all with the
    same sidedness, so one exported atlas material can preserve that state.
    """
    if int(materials_per_page) < 1:
        raise RuntimeError("Atlas page capacity must be positive.")
    layout = {}
    page_double_sided = {}
    page_cursor = 0
    for double_sided in (False, True):
        group = [index for index, material in enumerate(materials)
                 if (not bool(getattr(material, "use_backface_culling", False))) == double_sided]
        for offset, material_index in enumerate(group):
            page = page_cursor + offset // int(materials_per_page)
            tile = offset % int(materials_per_page)
            layout[material_index] = (page, tile)
            page_double_sided[page] = bool(double_sided)
        page_cursor += (len(group) + int(materials_per_page) - 1) // int(materials_per_page)
    return layout, page_double_sided, page_cursor


def _material_record(material, index, texture_files, texture_map, temp_dir):
    if material is None:
        material = bpy.data.materials.get("I-Ninja Default") or bpy.data.materials.new("I-Ninja Default")
    key = material.as_pointer()
    if key in texture_map:
        texture = texture_map[key]
    else:
        colour, image = _base_colour_and_image(material)
        texture = None
        if image:
            texture = "textures/texture_%03d.tga" % len(texture_files)
            tga_path = Path(temp_dir) / ("texture_%03d.tga" % len(texture_files))
            texture_files[texture] = _save_tga(image, tga_path)
        texture_map[key] = texture
    colour, _ = _base_colour_and_image(material)
    alpha_mode = str(material.get("ininja_alpha_mode", "OPAQUE")).upper()
    if alpha_mode not in {"OPAQUE", "MASK", "BLEND"}:
        alpha_mode = "OPAQUE"
    blend_mode = str(material.get("ininja_blend_mode", "normal")).lower()
    if blend_mode not in {"normal", "additive", "subtractive"}:
        blend_mode = "normal"
    cutoff = float(material.get("ininja_alpha_cutoff", 0.5))
    return {
        "name": material.name,
        "baseColor": [max(0.0, min(1.0, float(x))) for x in colour],
        "alphaMode": alpha_mode,
        "alphaCutoff": max(0.0, min(1.0, cutoff)),
        "blendMode": blend_mode,
        "doubleSided": not bool(material.use_backface_culling),
        "texture": texture,
    }


def _normal_matrix(matrix):
    return matrix.to_3x3().inverted().transposed()


def _loop_normal(mesh, loop_index):
    try:
        return mesh.corner_normals[loop_index].vector.copy()
    except Exception:
        return mesh.loops[loop_index].normal.copy()


def _add_mesh_object(obj, depsgraph, scale, geometry, mesh_records, materials, material_lookup, texture_files, texture_map, temp_dir):
    evaluated = obj.evaluated_get(depsgraph)
    mesh = evaluated.to_mesh()
    if mesh is None:
        return
    try:
        mesh.calc_loop_triangles()
        uv_layer = mesh.uv_layers.active
        normal_matrix = _normal_matrix(evaluated.matrix_world)
        by_material = {}
        for tri in mesh.loop_triangles:
            poly = mesh.polygons[tri.polygon_index]
            slot_index = int(poly.material_index)
            slots = obj.material_slots
            material = slots[slot_index].material if slot_index < len(slots) else None
            if material is None:
                material = bpy.data.materials.get("I-Ninja Default")
                if material is None:
                    material = bpy.data.materials.new("I-Ninja Default")
            if material.as_pointer() not in material_lookup:
                material_lookup[material.as_pointer()] = len(materials)
                materials.append(_material_record(material, len(materials), texture_files, texture_map, temp_dir))
            material_index = material_lookup[material.as_pointer()]
            group = by_material.setdefault(material_index, {"vertices": [], "indices": [], "lookup": {}})
            for loop_index in tri.loops:
                loop = mesh.loops[loop_index]
                vertex = evaluated.matrix_world @ mesh.vertices[loop.vertex_index].co
                vertex = _game_vec(vertex * scale)
                normal = normal_matrix @ _loop_normal(mesh, loop_index)
                normal.normalize()
                normal = _game_vec(normal)
                uv = tuple(uv_layer.data[loop_index].uv) if uv_layer else (0.0, 0.0)
                values = tuple(float(x) for x in (*vertex, *normal, *uv))
                key = tuple(round(x, 7) for x in values)
                vi = group["lookup"].get(key)
                if vi is None:
                    vi = len(group["vertices"])
                    if vi >= 65535:
                        raise RuntimeError("Mesh '%s' has more than 65,535 unique vertices in a material part; split it in Blender." % obj.name)
                    group["lookup"][key] = vi
                    group["vertices"].append(values)
                group["indices"].append(vi)
        for material_index, group in by_material.items():
            if not group["indices"]:
                continue
            while len(geometry) & 3:
                geometry.append(0)
            vertex_offset = len(geometry)
            for values in group["vertices"]:
                geometry.extend(struct.pack("<8f", *values))
            while len(geometry) & 1:
                geometry.append(0)
            index_offset = len(geometry)
            for index in group["indices"]:
                geometry.extend(struct.pack("<H", index))
            mesh_records.append({
                "name": obj.name + " / " + materials[material_index]["name"],
                "material": material_index,
                "vertexOffset": vertex_offset,
                "vertexCount": len(group["vertices"]),
                "indexOffset": index_offset,
                "indexCount": len(group["indices"]),
            })
    finally:
        evaluated.to_mesh_clear()


class EXPORT_SCENE_OT_ininja_model(bpy.types.Operator, ExportHelper):
    bl_idname = "export_scene.ininja_model"
    bl_label = "Export I-Ninja Model"
    bl_options = {"PRESET"}

    filename_ext = ".inimodel"
    filter_glob: StringProperty(default="*.inimodel", options={"HIDDEN"})
    selected_only: BoolProperty(name="Selected Objects Only", default=True)
    game_unit_scale: FloatProperty(name="Game Unit Scale", default=1.0, min=0.0001, max=10000.0)
    collision_type: EnumProperty(
        name="Collision Type",
        items=[("none", "None", "No collision metadata"), ("box", "Box", "Axis-aligned box"), ("sphere", "Sphere", "Bounding sphere"), ("capsule", "Capsule", "Capsule metadata"), ("mesh", "Mesh", "Triangle mesh metadata")],
        default="none",
    )
    collision_x: FloatProperty(name="Collision Size X", default=1.0, min=0.0)
    collision_y: FloatProperty(name="Collision Size Y", default=1.0, min=0.0)
    collision_z: FloatProperty(name="Collision Size Z", default=1.0, min=0.0)

    def draw(self, context):
        layout = self.layout
        layout.prop(self, "selected_only")
        layout.prop(self, "game_unit_scale")
        box = layout.box()
        box.label(text="Default collision metadata (not yet written to the game collision format)")
        box.prop(self, "collision_type", text="Type")
        row = box.row(align=True)
        row.prop(self, "collision_x")
        row.prop(self, "collision_y")
        row.prop(self, "collision_z")
        layout.label(text="Material custom properties: ininja_alpha_mode, ininja_blend_mode,")
        layout.label(text="ininja_alpha_cutoff. See blender_addon/README.md.")

    def execute(self, context):
        import tempfile
        path = Path(self.filepath)
        objects = [o for o in context.scene.objects if o.type == "MESH" and o.visible_get()]
        selected = [o for o in objects if o.select_get()]
        if self.selected_only and selected:
            objects = selected
        elif self.selected_only and not selected:
            self.report({"WARNING"}, "No mesh objects selected; exporting all visible mesh objects.")
        if not objects:
            self.report({"ERROR"}, "No visible mesh objects to export.")
            return {"CANCELLED"}
        collision_type = self.collision_type.lower()
        if collision_type not in {"none", "box", "sphere", "capsule", "mesh"}:
            self.report({"ERROR"}, "Collision type must be none, box, sphere, capsule or mesh.")
            return {"CANCELLED"}

        geometry = bytearray()
        mesh_records = []
        materials = []
        material_lookup = {}
        texture_files = {}
        texture_map = {}
        with tempfile.TemporaryDirectory(prefix="ininja_model_") as temp_dir:
            for obj in objects:
                try:
                    _add_mesh_object(obj, context.evaluated_depsgraph_get(), self.game_unit_scale,
                                     geometry, mesh_records, materials, material_lookup,
                                     texture_files, texture_map, temp_dir)
                except Exception as exc:
                    self.report({"ERROR"}, "%s: %s" % (obj.name, exc))
                    return {"CANCELLED"}
            if not mesh_records:
                self.report({"ERROR"}, "No triangulated mesh geometry was exported.")
                return {"CANCELLED"}
            manifest = {
                "format": "ininja-model",
                "version": 1,
                "name": path.stem,
                "coordinateSystem": "i-ninja-y-up",
                "units": "game-units",
                "geometryFile": "geometry.bin",
                "vertexLayout": "position3-normal3-uv2-f32",
                "indexFormat": "uint16-triangles",
                "meshes": mesh_records,
                "materials": materials,
                "collision": {
                    "type": collision_type,
                    "size": [self.collision_x, self.collision_y, self.collision_z],
                },
            }
            try:
                with zipfile.ZipFile(str(path), "w", compression=zipfile.ZIP_STORED) as archive:
                    archive.writestr("manifest.json", json.dumps(manifest, separators=(",", ":"), ensure_ascii=False))
                    archive.writestr("geometry.bin", bytes(geometry))
                    for name, data in texture_files.items():
                        archive.writestr(name, data)
            except Exception as exc:
                self.report({"ERROR"}, "Could not write .inimodel: %s" % exc)
                return {"CANCELLED"}
        self.report({"INFO"}, "Exported %d mesh part(s), %d material(s), %d texture(s)." %
                    (len(mesh_records), len(materials), len(texture_files)))
        return {"FINISHED"}



# -----------------------------------------------------------------------------
# Native level-model bundle (.inilevel)
# -----------------------------------------------------------------------------
# Retail PC LCM evidence:
#   * render VB: 24-byte vertices = float3 position, BGRA8 diffuse, float2 UV
#   * render indices: uint16 triangle indices (native LCM parts later stitch strips)
#   * LCM collision header: relocated pointer at A+0x20, record count at A+0x24
#   * collision records: float3 position + uint32 flags (16 bytes)
#   * collision triangle closes on bit 0x40; valid record bit 0x80;
#     bit 0x100 reverses the first two vertices; material tag is flags >> 16.
# This exporter writes an interchange bundle. It does not yet write a native LCM.


def _level_byte(value):
    value = max(0.0, min(1.0, float(value)))
    return max(0, min(255, int(round(value * 255.0))))


def _rgba_to_bgra8(rgba):
    if len(rgba) < 4:
        rgba = tuple(rgba[:3]) + (1.0,)
    return (_level_byte(rgba[2]), _level_byte(rgba[1]), _level_byte(rgba[0]), _level_byte(rgba[3]))


def _pack_level_render_vertex(position, rgba, uv):
    """Pack a retail LCM render vertex: XYZ float32, BGRA8, UV float32."""
    bgra = _rgba_to_bgra8(rgba)
    if len(position) != 3 or len(uv) != 2:
        raise ValueError("level render vertices require position3 and uv2")
    values = tuple(float(x) for x in position) + tuple(int(x) for x in bgra) + tuple(float(x) for x in uv)
    if not all(math.isfinite(x) for x in values):
        raise ValueError("level render vertex contains a non-finite component")
    return struct.pack("<3f4B2f", *values)


def _pack_level_collision_triangle(points, material_tag):
    """Pack one independent triangle into the retail 16-byte LCM collision stream."""
    tag = int(material_tag)
    if tag < 0 or tag > 0xFFFF:
        raise ValueError("collision material tag must be in the 0..65535 range")
    if len(points) != 3:
        raise ValueError("collision triangle must have exactly three vertices")
    out = bytearray()
    for index, point in enumerate(points):
        if len(point) != 3:
            raise ValueError("collision record position must contain three coordinates")
        xyz = tuple(float(x) for x in point)
        if not all(math.isfinite(x) and abs(x) < 1.0e7 for x in xyz):
            raise ValueError("collision triangle contains an invalid coordinate")
        # Material occupies the high 16 bits on every record. The final record
        # closes this triangle. The input winding is kept in source loop order.
        flags = (tag << 16) | 0x80 | (0x40 if index == 2 else 0)
        out.extend(struct.pack("<3fI", *xyz, flags))
    return bytes(out)


def _validate_level_collision_stream(data):
    """Validate the triangle-per-three-record interchange representation."""
    if len(data) % 48:
        raise ValueError("collision stream must contain complete 3-record triangles")
    triangle_count = len(data) // 48
    for tri in range(triangle_count):
        base = tri * 48
        tags = []
        for corner in range(3):
            flags = struct.unpack_from("<I", data, base + corner * 16 + 12)[0]
            if not (flags & 0x80):
                raise ValueError("collision triangle %d has a record without valid bit 0x80" % tri)
            if bool(flags & 0x40) != (corner == 2):
                raise ValueError("collision triangle %d has an invalid triangle-end bit pattern" % tri)
            tags.append((flags >> 16) & 0xFFFF)
        if len(set(tags)) != 1:
            raise ValueError("collision triangle %d has inconsistent material tags" % tri)
    return triangle_count


def _level_colour_attribute(mesh, requested_name=""):
    attributes = getattr(mesh, "color_attributes", None)
    if attributes is None:
        return None
    if requested_name:
        attribute = attributes.get(requested_name)
        if attribute is None:
            raise RuntimeError("Mesh '%s' has no colour attribute named '%s'." % (mesh.name, requested_name))
    else:
        attribute = getattr(attributes, "active_color", None) or getattr(attributes, "active", None)
    if attribute is None:
        return None
    if attribute.domain not in {"POINT", "CORNER"}:
        raise RuntimeError("Vertex colour attribute '%s' must use POINT or CORNER domain." % attribute.name)
    if getattr(attribute, "data_type", "") not in {"FLOAT_COLOR", "BYTE_COLOR"}:
        raise RuntimeError("Vertex colour attribute '%s' must be FLOAT_COLOR or BYTE_COLOR." % attribute.name)
    return attribute


def _level_loop_colour(mesh, attribute, loop_index, vertex_index):
    if attribute is None:
        return (1.0, 1.0, 1.0, 1.0)
    index = loop_index if attribute.domain == "CORNER" else vertex_index
    if index < 0 or index >= len(attribute.data):
        raise RuntimeError("Vertex colour attribute '%s' has an invalid data index." % attribute.name)
    colour = attribute.data[index].color
    if len(colour) < 4:
        return tuple(float(x) for x in colour[:3]) + (1.0,)
    return tuple(float(x) for x in colour[:4])


def _level_face_tag_attribute(mesh, attribute_name):
    attributes = getattr(mesh, "attributes", None)
    attribute = attributes.get(attribute_name) if attributes is not None else None
    if attribute is None:
        return None
    if attribute.domain != "FACE" or attribute.data_type != "INT":
        raise RuntimeError("Face tag attribute '%s' must be an INT attribute on the FACE domain." % attribute_name)
    return attribute


def _level_material_collision_tag(material, default_tag):
    if material is None:
        return int(default_tag)
    try:
        value = int(getattr(material, "ininja_collision_tag", -1))
    except Exception:
        value = -1
    if value < 0:
        try:
            value = int(material.get("ininja_collision_tag", -1))
        except Exception:
            value = -1
    return int(default_tag) if value < 0 else value


def _level_face_collision_tag(mesh, obj, polygon, face_attribute, default_tag):
    if face_attribute is not None:
        if polygon.index >= len(face_attribute.data):
            raise RuntimeError("Face collision tag attribute is shorter than the mesh polygon list.")
        tag = int(face_attribute.data[polygon.index].value)
    else:
        material = mesh.materials[polygon.material_index] if polygon.material_index < len(mesh.materials) else None
        if material is None and polygon.material_index < len(obj.material_slots):
            material = obj.material_slots[polygon.material_index].material
        tag = _level_material_collision_tag(material, default_tag)
    if tag < 0 or tag > 0xFFFF:
        raise RuntimeError("Collision face %d on '%s' has tag %d; tags must be 0..65535." % (polygon.index, obj.name, tag))
    return tag


def _level_world_position(evaluated, mesh, vertex_index, scale):
    return _game_vec((evaluated.matrix_world @ mesh.vertices[vertex_index].co) * scale)


def _add_level_render_object(obj, depsgraph, scale, requested_colour_attribute,
                             geometry, mesh_records, materials, material_lookup,
                             texture_files, texture_map, temp_dir):
    evaluated = obj.evaluated_get(depsgraph)
    mesh = evaluated.to_mesh(preserve_all_data_layers=True, depsgraph=depsgraph)
    if mesh is None:
        return None
    try:
        mesh.calc_loop_triangles()
        uv_layer = mesh.uv_layers.active
        colour_attribute = _level_colour_attribute(mesh, requested_colour_attribute)
        by_material = {}
        for tri in mesh.loop_triangles:
            polygon = mesh.polygons[tri.polygon_index]
            slot_index = int(polygon.material_index)
            material = mesh.materials[slot_index] if slot_index < len(mesh.materials) else None
            if material is None and slot_index < len(obj.material_slots):
                material = obj.material_slots[slot_index].material
            if material is None:
                material = bpy.data.materials.get("I-Ninja Default") or bpy.data.materials.new("I-Ninja Default")
            pointer = material.as_pointer()
            if pointer not in material_lookup:
                material_lookup[pointer] = len(materials)
                materials.append(_material_record(material, len(materials), texture_files, texture_map, temp_dir))
            material_index = material_lookup[pointer]
            group = by_material.setdefault(material_index, {"vertices": [], "indices": [], "lookup": {}})
            for loop_index in tri.loops:
                loop = mesh.loops[loop_index]
                position = _level_world_position(evaluated, mesh, loop.vertex_index, scale)
                colour = _level_loop_colour(mesh, colour_attribute, loop_index, loop.vertex_index)
                bgra = _rgba_to_bgra8(colour)
                uv = tuple(float(x) for x in uv_layer.data[loop_index].uv) if uv_layer else (0.0, 0.0)
                key = tuple(round(float(x), 7) for x in position) + tuple(bgra) + tuple(round(x, 7) for x in uv)
                vertex_index = group["lookup"].get(key)
                if vertex_index is None:
                    vertex_index = len(group["vertices"])
                    if vertex_index >= 65535:
                        raise RuntimeError("Level part '%s' exceeds 65,535 unique vertices; split the mesh by material or object." % obj.name)
                    group["lookup"][key] = vertex_index
                    group["vertices"].append((position, colour, uv))
                group["indices"].append(vertex_index)
        added = []
        for material_index, group in by_material.items():
            if not group["indices"]:
                continue
            while len(geometry) & 3:
                geometry.append(0)
            vertex_offset = len(geometry)
            for position, colour, uv in group["vertices"]:
                geometry.extend(_pack_level_render_vertex(position, colour, uv))
            while len(geometry) & 1:
                geometry.append(0)
            index_offset = len(geometry)
            for index in group["indices"]:
                geometry.extend(struct.pack("<H", index))
            base_colour = materials[material_index].get("baseColor", [1, 1, 1, 1])
            record = {
                "name": obj.name + " / " + materials[material_index]["name"],
                "object": obj.name,
                "material": material_index,
                "vertexOffset": vertex_offset,
                "vertexCount": len(group["vertices"]),
                "indexOffset": index_offset,
                "indexCount": len(group["indices"]),
                "partColourBGRA": list(_rgba_to_bgra8(base_colour)),
            }
            mesh_records.append(record)
            added.append(record)
        return {"name": obj.name, "role": "render", "parts": len(added),
                "colourAttribute": getattr(colour_attribute, "name", None),
                "transformBaked": True}
    finally:
        evaluated.to_mesh_clear()


def _add_level_collision_object(obj, depsgraph, scale, face_tag_attribute_name,
                                default_tag, collision_records, collision_objects,
                                material_counts):
    evaluated = obj.evaluated_get(depsgraph)
    mesh = evaluated.to_mesh(preserve_all_data_layers=True, depsgraph=depsgraph)
    if mesh is None:
        return None
    try:
        mesh.calc_loop_triangles()
        face_attribute = _level_face_tag_attribute(mesh, face_tag_attribute_name)
        start_record = len(collision_records) // 16
        triangle_count = 0
        for tri in mesh.loop_triangles:
            polygon = mesh.polygons[tri.polygon_index]
            tag = _level_face_collision_tag(mesh, obj, polygon, face_attribute, default_tag)
            points = [_level_world_position(evaluated, mesh, mesh.loops[loop_index].vertex_index, scale)
                      for loop_index in tri.loops]
            collision_records.extend(_pack_level_collision_triangle(points, tag))
            material_counts[tag] = material_counts.get(tag, 0) + 1
            triangle_count += 1
        record_count = (len(collision_records) // 16) - start_record
        result = {"name": obj.name, "role": "collision", "startRecord": start_record,
                  "recordCount": record_count, "triangleCount": triangle_count,
                  "faceTagAttribute": face_attribute.name if face_attribute else None,
                  "transformBaked": True}
        collision_objects.append(result)
        return result
    finally:
        evaluated.to_mesh_clear()


class EXPORT_SCENE_OT_ininja_level(bpy.types.Operator, ExportHelper):
    bl_idname = "export_scene.ininja_level"
    bl_label = "Export I-Ninja Level Model"
    bl_options = {"PRESET"}

    filename_ext = ".inilevel"
    filter_glob: StringProperty(default="*.inilevel", options={"HIDDEN"})
    selected_only: BoolProperty(name="Selected Objects Only", default=True)
    game_unit_scale: FloatProperty(name="Game Unit Scale", default=1.0, min=0.0001, max=10000.0)
    vertex_colour_attribute: StringProperty(name="Vertex Colour Attribute", default="", description="Blank uses each render mesh's active colour attribute; blank meshes export white")
    face_tag_attribute: StringProperty(name="Face Collision Tag Attribute", default="ininja_collision_tag")
    default_collision_tag: IntProperty(name="Default Collision Tag", default=1, min=0, max=65535)

    def draw(self, context):
        layout = self.layout
        layout.prop(self, "selected_only")
        layout.prop(self, "game_unit_scale")
        layout.prop(self, "vertex_colour_attribute")
        box = layout.box()
        box.label(text="Separate collision objects use the FACE INT attribute below.")
        box.prop(self, "face_tag_attribute")
        box.prop(self, "default_collision_tag")
        layout.label(text="Render objects export active material textures and BGRA8 vertex colours.")
        layout.label(text="Transforms are baked into level-space vertex positions.")

    def execute(self, context):
        path = Path(self.filepath)
        candidates = [o for o in context.scene.objects if o.type == "MESH" and o.visible_get()]
        selected = [o for o in candidates if o.select_get()]
        if self.selected_only and selected:
            candidates = selected
        elif self.selected_only and not selected:
            self.report({"WARNING"}, "No mesh objects selected; exporting all visible mesh objects.")
        if not candidates:
            self.report({"ERROR"}, "No visible mesh objects to export.")
            return {"CANCELLED"}

        render_objects, collision_mesh_objects = [], []
        for obj in candidates:
            role = str(getattr(obj, "ininja_level_role", obj.get("ininja_level_role", "render"))).lower()
            if role == "collision":
                collision_mesh_objects.append(obj)
            else:
                render_objects.append(obj)
        if not render_objects:
            self.report({"ERROR"}, "At least one object must have the Render role.")
            return {"CANCELLED"}
        if self.default_collision_tag < 0 or self.default_collision_tag > 0xFFFF:
            self.report({"ERROR"}, "Default collision tag must be between 0 and 65535.")
            return {"CANCELLED"}

        import tempfile
        render_geometry = bytearray()
        collision_records = bytearray()
        render_meshes, collision_objects, source_objects = [], [], []
        materials, material_lookup, texture_files, texture_map = [], {}, {}, {}
        material_counts = {}
        depsgraph = context.evaluated_depsgraph_get()
        with tempfile.TemporaryDirectory(prefix="ininja_level_") as temp_dir:
            try:
                for obj in render_objects:
                    source_objects.append(_add_level_render_object(
                        obj, depsgraph, self.game_unit_scale, self.vertex_colour_attribute.strip(),
                        render_geometry, render_meshes, materials, material_lookup,
                        texture_files, texture_map, temp_dir))
                for obj in collision_mesh_objects:
                    source_objects.append(_add_level_collision_object(
                        obj, depsgraph, self.game_unit_scale, self.face_tag_attribute.strip() or "ininja_collision_tag",
                        self.default_collision_tag, collision_records, collision_objects, material_counts))
                if not render_meshes:
                    raise RuntimeError("No render triangles were exported. Check the Render-role objects and their evaluated geometry.")
                collision_triangle_count = _validate_level_collision_stream(collision_records)
                manifest = {
                    "format": "ininja-level-model",
                    "version": 1,
                    "name": path.stem,
                    "coordinateSystem": "i-ninja-y-up",
                    "units": "game-units",
                    "transformPolicy": "object world transforms and gameUnitScale are baked into vertex positions",
                    "render": {
                        "geometryFile": "render.bin",
                        "vertexLayout": "position3-bgra8-uv2-f32",
                        "vertexStride": 24,
                        "colourEncoding": "BGRA8",
                        "colourSource": "Blender active or named POINT/CORNER color attribute; white when absent",
                        "colourValues": "Quantized directly from Blender attribute values; no additional gamma conversion",
                        "indexFormat": "uint16-triangles",
                        "meshes": render_meshes,
                    },
                    "collision": {
                        "present": bool(collision_records),
                        "geometryFile": "collision.bin" if collision_records else None,
                        "recordLayout": "position3-f32-flags-u32",
                        "recordStride": 16,
                        "recordCount": len(collision_records) // 16,
                        "triangleCount": collision_triangle_count,
                        "materialTagBits": "flags[31:16]",
                        "flags": {"valid": "0x0080", "triangleEnd": "0x0040", "reverseFirstTwoVertices": "0x0100"},
                        "winding": "source Blender loop-triangle order; no automatic normal or winding repair",
                        "faceTagAttribute": self.face_tag_attribute.strip() or "ininja_collision_tag",
                        "tagPriority": ["FACE INT mesh attribute", "material ininja_collision_tag property", "defaultCollisionTag"],
                        "defaultCollisionTag": int(self.default_collision_tag),
                        "objects": collision_objects,
                        "materialTagTriangleCounts": {"0x%04X" % k: v for k, v in sorted(material_counts.items())},
                    },
                    "materials": materials,
                    "sourceObjects": source_objects,
                    "nativeOutputStatus": "interchange bundle only; editor native LCM writer is not implemented in this step",
                }
                with zipfile.ZipFile(str(path), "w", compression=zipfile.ZIP_STORED) as archive:
                    archive.writestr("manifest.json", json.dumps(manifest, separators=(",", ":"), ensure_ascii=False))
                    archive.writestr("render.bin", bytes(render_geometry))
                    if collision_records:
                        archive.writestr("collision.bin", bytes(collision_records))
                    for name, data in texture_files.items():
                        archive.writestr(name, data)
            except Exception as exc:
                self.report({"ERROR"}, "Could not export I-Ninja level model: %s" % exc)
                return {"CANCELLED"}

        self.report({"INFO"}, "Exported %d render part(s), %d material(s), %d collision triangle(s), %d texture(s)." %
                    (len(render_meshes), len(materials), collision_triangle_count, len(texture_files)))
        return {"FINISHED"}


class MESH_OT_ininja_set_collision_face_tag(bpy.types.Operator):
    bl_idname = "mesh.ininja_set_collision_face_tag"
    bl_label = "Assign I-Ninja Collision Tag to Selected Faces"
    bl_description = "Write the scene's current 16-bit material tag into the ininja_collision_tag face attribute"
    bl_options = {"REGISTER", "UNDO"}

    @classmethod
    def poll(cls, context):
        return context.mode == "EDIT_MESH" and context.edit_object is not None and context.edit_object.type == "MESH"

    def execute(self, context):
        import bmesh
        obj = context.edit_object
        bm = bmesh.from_edit_mesh(obj.data)
        layer_name = "ininja_collision_tag"
        layer = bm.faces.layers.int.get(layer_name)
        default_value = int(context.scene.ininja_level_default_collision_tag)
        if layer is None:
            layer = bm.faces.layers.int.new(layer_name)
            for face in bm.faces:
                face[layer] = default_value
        tag = int(context.scene.ininja_level_face_tag_value)
        if tag < 0 or tag > 0xFFFF:
            self.report({"ERROR"}, "Collision tag must be between 0 and 65535.")
            return {"CANCELLED"}
        count = 0
        for face in bm.faces:
            if face.select:
                face[layer] = tag
                count += 1
        if not count:
            self.report({"WARNING"}, "No faces selected. Select faces in Edit Mode first.")
            return {"CANCELLED"}
        bmesh.update_edit_mesh(obj.data, loop_triangles=True, destructive=False)
        self.report({"INFO"}, "Assigned 0x%04X to %d selected face(s)." % (tag, count))
        return {"FINISHED"}


class VIEW3D_PT_ininja_level_export(bpy.types.Panel):
    bl_label = "I-Ninja Level Export"
    bl_idname = "VIEW3D_PT_ininja_level_export"
    bl_space_type = "VIEW_3D"
    bl_region_type = "UI"
    bl_category = "I-Ninja"

    def draw(self, context):
        layout = self.layout
        obj = context.object
        if obj and obj.type == "MESH":
            layout.prop(obj, "ininja_level_role", text="Export role")
            if obj.ininja_level_role == "collision":
                layout.label(text="This object is exported only to collision.bin.", icon="PHYSICS")
                if obj.active_material:
                    layout.prop(obj.active_material, "ininja_collision_tag", text="Material default tag")
            else:
                layout.label(text="This object contributes visible level geometry.", icon="MESH_DATA")
                layout.label(text="Active colour attribute is exported as baked lighting.")
        else:
            layout.label(text="Select a mesh object to set its level-export role.")
        box = layout.box()
        box.label(text="Collision face material tags")
        box.prop(context.scene, "ininja_level_default_collision_tag", text="Default tag")
        box.prop(context.scene, "ininja_level_tag_preset", text="Material preset")
        box.prop(context.scene, "ininja_level_face_tag_value", text="Assign tag (decimal)")
        if context.mode == "EDIT_MESH":
            box.operator("mesh.ininja_set_collision_face_tag", icon="FACESEL")
        else:
            box.label(text="In Edit Mode, select faces then assign the tag.")
        box.label(text="Face INT attribute: ininja_collision_tag")


_LEVEL_MATERIAL_TAG_PRESETS = (
    ("TAG_0000", "0x0000 — No debug text", "No text shown by the supplied debug material viewer"),
    ("TAG_0001", "0x0001 — Can't run on this", "Default non-walkable surface"),
    ("TAG_0002", "0x0002 — Grass", "Grass"),
    ("TAG_0003", "0x0003 — Gravel", "Gravel variant"),
    ("TAG_0004", "0x0004 — Gravel", "Gravel variant"),
    ("TAG_0005", "0x0005 — Wood (Rough)", "Rough wood"),
    ("TAG_0006", "0x0006 — Wood (Polished)", "Polished wood"),
    ("TAG_0007", "0x0007 — Stone", "Stone"),
    ("TAG_0008", "0x0008 — Marble", "Marble"),
    ("TAG_0009", "0x0009 — Carpet", "Carpet"),
    ("TAG_000A", "0x000A — Metal (Solid)", "Solid metal; confirmed standable/wall-running tag in prior tests"),
    ("TAG_000B", "0x000B — Metal (Hollow)", "Hollow metal"),
    ("TAG_000C", "0x000C — Glass", "Glass"),
    ("TAG_000D", "0x000D — Water", "Water"),
    ("TAG_000E", "0x000E — Speed Boost", "Speed boost"),
    ("TAG_000F", "0x000F — Slippy", "Slippery surface"),
    ("TAG_0010", "0x0010 — Sticky", "Sticky surface"),
    ("TAG_0011", "0x0011 — No debug text", "No text shown by the supplied debug material viewer"),
    ("TAG_0101", "0x0101 — Can't run on this", "Extended value; additional 0x0100 component not decoded"),
    ("TAG_0105", "0x0105 — Wood (Rough)", "Extended value; additional 0x0100 component not decoded"),
    ("TAG_010A", "0x010A — Metal (Solid)", "Extended value; additional 0x0100 component not decoded"),
    ("CUSTOM", "Custom numeric value", "Use the numeric tag field below"),
)


def _level_tag_preset_update(scene, context):
    preset = str(scene.ininja_level_tag_preset)
    if preset.startswith("TAG_"):
        scene.ininja_level_face_tag_value = int(preset[4:], 16)


def _register_level_export_properties():
    bpy.types.Object.ininja_level_role = EnumProperty(
        name="I-Ninja Level Export Role",
        items=[("render", "Render Mesh", "Visible level geometry with textures and baked vertex colours"),
               ("collision", "Collision Mesh", "Separate collision geometry with per-face material tags")],
        default="render")
    bpy.types.Material.ininja_collision_tag = IntProperty(
        name="I-Ninja Collision Material Tag", default=-1, min=-1, max=65535,
        description="Fallback tag for collision faces using this material; -1 uses the scene default")
    bpy.types.Scene.ininja_level_default_collision_tag = IntProperty(
        name="Default Collision Material Tag", default=1, min=0, max=65535)
    bpy.types.Scene.ininja_level_face_tag_value = IntProperty(
        name="Face Collision Material Tag", default=1, min=0, max=65535,
        description="Raw unsigned 16-bit collision material tag; decimal input")
    bpy.types.Scene.ininja_level_tag_preset = EnumProperty(
        name="Material Tag Preset", items=_LEVEL_MATERIAL_TAG_PRESETS,
        default="TAG_0001", update=_level_tag_preset_update)


def _unregister_level_export_properties():
    for owner, name in ((bpy.types.Scene, "ininja_level_tag_preset"),
                        (bpy.types.Scene, "ininja_level_face_tag_value"),
                        (bpy.types.Scene, "ininja_level_default_collision_tag"),
                        (bpy.types.Material, "ininja_collision_tag"),
                        (bpy.types.Object, "ininja_level_role")):
        if hasattr(owner, name):
            delattr(owner, name)



# -----------------------------------------------------------------------------
# Rigged playable-character interchange (.inichar)
# -----------------------------------------------------------------------------
# This is a Blender/editor interchange format, not a native PC player resource.
# The first supported template is the retail 46-bone main Ninja rig.

ININJA_NINJA_RIG_TEMPLATE_ID = "ninja-player-46-v2"
ININJA_NINJA_RIG_TEMPLATE_HASH = "ce7b1d61d1eedea53d0d1155038ae3b4cdcde8a3128860f6dc1a3beca63bc20d"
ININJA_LEGACY_RIG_TEMPLATE_ID = "ninja-player-46-v1"
ININJA_LEGACY_RIG_TEMPLATE_HASH = "c32bfa6cd05c92d40af8d7d422026685c04c2ea64947b224a0c158157f4840a8"
ININJA_SUPPORTED_RIG_TEMPLATES = {
    ININJA_NINJA_RIG_TEMPLATE_ID: ININJA_NINJA_RIG_TEMPLATE_HASH,
    ININJA_LEGACY_RIG_TEMPLATE_ID: ININJA_LEGACY_RIG_TEMPLATE_HASH,
}
ININJA_CHARACTER_VERTEX_STRIDE = 56  # pos3/nrm3/uv2 + four u16 bone IDs + four f32 weights


def _inichar_read_template(path):
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    if data.get("format") != "ininja-player-rig-template" or data.get("version") != 1:
        raise RuntimeError("Unsupported I-Ninja rig template format/version.")
    template_id = data.get("templateId")
    expected_hash = ININJA_SUPPORTED_RIG_TEMPLATES.get(template_id)
    if expected_hash is None:
        raise RuntimeError("This exporter supports the retail 46-bone Ninja v1 legacy and v2 upright templates only.")
    if data.get("templateHash") != expected_hash:
        raise RuntimeError("The rig template hash does not match its published retail Ninja template fingerprint.")
    bones = data.get("bones")
    if not isinstance(bones, list) or len(bones) != 46:
        raise RuntimeError("The Ninja player template must contain exactly 46 bones.")
    hash_payload = {
        "templateId": data["templateId"],
        "bones": [{key: bone.get(key) for key in ("index", "name", "blenderName", "parent", "localMatrixBlenderRow")} for bone in bones],
    }
    actual_hash = hashlib.sha256(json.dumps(hash_payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")).hexdigest()
    if actual_hash != expected_hash:
        raise RuntimeError("The rig template contents do not match its published SHA-256 fingerprint.")
    if abs(float(data.get("gameUnitScale", 0.0)) - 1.0) > 1e-6 or int(data.get("skinInfluenceLimit", 0)) != 3:
        raise RuntimeError("The retail player rig must use game-unit scale 1.0 and a three-influence skin limit.")
    seen = set()
    for i, bone in enumerate(bones):
        if int(bone.get("index", -1)) != i or not bone.get("name") or not bone.get("blenderName"):
            raise RuntimeError("Rig template bone table is not in stable index order at bone %d." % i)
        if bone["blenderName"] in seen:
            raise RuntimeError("Rig template contains a duplicate Blender bone name: %s" % bone["blenderName"])
        seen.add(bone["blenderName"])
        parent = int(bone.get("parent", -1))
        if parent < 0 or parent >= len(bones) or (i == 0 and parent != 0) or (i != 0 and parent == i):
            raise RuntimeError("Rig template has an invalid parent index at bone %d." % i)
        matrix = bone.get("worldMatrixBlenderRow")
        local_matrix = bone.get("localMatrixBlenderRow")
        head = bone.get("headBlender")
        tail = bone.get("tailBlender")
        if not isinstance(head, list) or len(head) != 3 or not isinstance(tail, list) or len(tail) != 3:
            raise RuntimeError("Rig template has invalid Blender preview endpoints at bone %d." % i)
        for vector_name, vector in (("head", head), ("tail", tail)):
            if any(not math.isfinite(float(value)) for value in vector):
                raise RuntimeError("Rig template has non-finite Blender %s data at bone %d." % (vector_name, i))
        for matrix_name, candidate in (("world", matrix), ("local", local_matrix)):
            if not isinstance(candidate, list) or len(candidate) != 4 or any(not isinstance(row, list) or len(row) != 4 for row in candidate):
                raise RuntimeError("Rig template has an invalid %s rest matrix at bone %d." % (matrix_name, i))
            if any(not math.isfinite(float(value)) for row in candidate for value in row):
                raise RuntimeError("Rig template has non-finite %s rest data at bone %d." % (matrix_name, i))
        # Blender's local bone Y axis must agree with head-to-tail. The earlier
        # template pointed some display tails toward child joints instead, which
        # can contradict the actual rest matrix (notably Scene Root).
        world = matrix
        axis_y = [float(value) for value in world[1][:3]]  # row-vector data: Y basis is row 1
        direction = [float(tail[j]) - float(head[j]) for j in range(3)]
        axis_len = math.sqrt(sum(value * value for value in axis_y))
        direction_len = math.sqrt(sum(value * value for value in direction))
        if axis_len < 1e-8 or direction_len < 1e-6:
            raise RuntimeError("Rig template has a degenerate Blender preview bone at index %d." % i)
        alignment = sum(direction[j] * axis_y[j] for j in range(3)) / (axis_len * direction_len)
        if alignment < 0.999:
            raise RuntimeError("Rig template bone %d (%s) preview tail conflicts with its rest-matrix Y axis (alignment %.6f)." % (i, bone["name"], alignment))
    return data


def _inichar_matrix_rows(matrix):
    return [[float(matrix[r][c]) for c in range(4)] for r in range(4)]


class IMPORT_SCENE_OT_ininja_rig_template(bpy.types.Operator, ImportHelper):
    bl_idname = "import_scene.ininja_rig_template"
    bl_label = "Import I-Ninja Player Rig Template"
    bl_options = {"REGISTER", "UNDO"}
    filename_ext = ".inirit"
    filter_glob: StringProperty(default="*.inirit", options={"HIDDEN"})

    def execute(self, context):
        arm_data = None
        arm_obj = None
        try:
            from mathutils import Matrix, Vector
            if context.mode != "OBJECT" and context.active_object is not None:
                bpy.ops.object.mode_set(mode="OBJECT")
            template = _inichar_read_template(self.filepath)
            arm_data = bpy.data.armatures.new("I-Ninja Ninja Player Rig 46")
            arm_obj = bpy.data.objects.new("I-Ninja Ninja Player Rig 46", arm_data)
            context.collection.objects.link(arm_obj)
            for obj in context.selected_objects:
                obj.select_set(False)
            arm_obj.select_set(True)
            context.view_layer.objects.active = arm_obj
            bpy.ops.object.mode_set(mode="EDIT")
            edit_bones = {}
            try:
                # Create all bones first, then assign the exact hierarchy, and only
                # after that set armature-space matrices. Parenting can otherwise
                # adjust an EditBone's local rest transform as a side effect.
                for record in template["bones"]:
                    edit_bone = arm_data.edit_bones.new(record["blenderName"])
                    edit_bone.use_deform = int(record["index"]) in ININJA_NINJA_SKIN_BONE_INDICES
                    edit_bones[int(record["index"])] = edit_bone
                for record in template["bones"]:
                    index = int(record["index"])
                    parent = int(record["parent"])
                    if index != 0:
                        edit_bones[index].parent = edit_bones[parent]
                    edit_bones[index].use_connect = False
                for record in template["bones"]:
                    edit_bone = edit_bones[int(record["index"])]
                    # Construct the bone from its target armature-space axes rather
                    # than assigning EditBone.matrix directly. Blender represents a
                    # bone's local Y axis as head-to-tail; building that axis first
                    # avoids a direction/roll ambiguity in the synthetic Scene Root.
                    # The template stores row-vector matrices, while mathutils uses
                    # column-vector matrices, so transpose before reading its axes.
                    target_matrix = Matrix(record["worldMatrixBlenderRow"]).transposed()
                    target_rotation = target_matrix.to_3x3()
                    target_head = target_matrix.to_translation()
                    target_y = (target_rotation @ Vector((0.0, 1.0, 0.0))).normalized()
                    target_z = (target_rotation @ Vector((0.0, 0.0, 1.0))).normalized()
                    preview_length = max(0.025, float(record.get("previewLength", 0.04)))
                    edit_bone.head = target_head
                    edit_bone.tail = target_head + target_y * preview_length
                    edit_bone.align_roll(target_z)
            finally:
                bpy.ops.object.mode_set(mode="OBJECT")

            arm_data.display_type = "STICK"
            arm_obj.show_in_front = True
            arm_data["ininja_template_id"] = template["templateId"]
            arm_data["ininja_template_hash"] = template["templateHash"]
            arm_data["ininja_template_bone_count"] = int(template["boneCount"])
            arm_obj["ininja_template_id"] = template["templateId"]
            arm_obj["ininja_template_hash"] = template["templateHash"]
            arm_obj["ininja_game_unit_scale"] = float(template["gameUnitScale"])
            arm_obj["ininja_coordinate_system"] = "blender-z-up" if template["templateId"] == ININJA_NINJA_RIG_TEMPLATE_ID else "legacy-sideways-v1"
            world_matrix = _inichar_matrix_rows(arm_obj.matrix_world)
            identity = [[1.0 if r == c else 0.0 for c in range(4)] for r in range(4)]
            if max(abs(world_matrix[r][c] - identity[r][c]) for r in range(4) for c in range(4)) > 1e-6:
                raise RuntimeError("The imported armature object did not retain an identity world transform.")
            for record in template["bones"]:
                bone = arm_data.bones[record["blenderName"]]
                actual_matrix_native = bone.matrix_local
                expected_matrix_native = Matrix(record["worldMatrixBlenderRow"]).transposed()
                rest_error = max(abs(float(actual_matrix_native[r][c]) - float(expected_matrix_native[r][c])) for r in range(4) for c in range(4))
                if rest_error > 1e-5:
                    raise RuntimeError("Blender constructed bone %d (%s) with armature-space rest-matrix error %.3g (expected column-vector matrix); the template import cannot safely continue." % (record["index"], record["name"], rest_error))
                # Store matrix_local in Blender's native column-vector convention;
                # export validation compares the same representation later.
                actual_matrix = _inichar_matrix_rows(actual_matrix_native)
                bone["ininja_bone_index"] = int(record["index"])
                bone["ininja_native_name"] = record["name"]
                bone["ininja_expected_blender_name"] = record["blenderName"]
                bone["ininja_parent_index"] = int(record["parent"])
                bone["ininja_expected_world_matrix_row"] = json.dumps(record["worldMatrixBlenderRow"], separators=(",", ":"))
                bone["ininja_imported_matrix_local"] = json.dumps(actual_matrix, separators=(",", ":"))
            self.report({"INFO"}, "Created and verified the retail 46-bone Ninja rig template. Keep its rest pose and object transforms unchanged.")
            return {"FINISHED"}
        except Exception as exc:
            if arm_obj is not None:
                try:
                    bpy.data.objects.remove(arm_obj, do_unlink=True)
                except Exception:
                    pass
            if arm_data is not None and arm_data.users == 0:
                try:
                    bpy.data.armatures.remove(arm_data)
                except Exception:
                    pass
            self.report({"ERROR"}, "Could not import I-Ninja rig template: %s" % exc)
            return {"CANCELLED"}


def _inichar_find_armature(context):
    candidates = [obj for obj in context.scene.objects if obj.type == "ARMATURE" and
                  obj.get("ininja_template_id") in ININJA_SUPPORTED_RIG_TEMPLATES]
    if len(candidates) != 1:
        raise RuntimeError("Scene must contain exactly one armature imported from a supported I-Ninja 46-bone v1/v2 template; found %d." % len(candidates))
    arm_obj = candidates[0]
    expected_hash = ININJA_SUPPORTED_RIG_TEMPLATES.get(str(arm_obj.get("ininja_template_id")))
    if not expected_hash or arm_obj.get("ininja_template_hash") != expected_hash or arm_obj.data.get("ininja_template_hash") != expected_hash:
        raise RuntimeError("The selected armature is not an unmodified supported retail Ninja rig template.")
    if abs(float(arm_obj.get("ininja_game_unit_scale", 0.0)) - 1.0) > 1e-6:
        raise RuntimeError("The rig template game-unit scale must remain 1.0.")
    if any(abs(float(v)) > 1e-6 for v in arm_obj.location) or any(abs(float(v)) > 1e-6 for v in arm_obj.rotation_euler) or any(abs(float(v) - 1.0) > 1e-6 for v in arm_obj.scale):
        raise RuntimeError("Do not move, rotate or scale the template armature object; adjust the mesh instead.")
    world_matrix = _inichar_matrix_rows(arm_obj.matrix_world)
    identity = [[1.0 if r == c else 0.0 for c in range(4)] for r in range(4)]
    if max(abs(world_matrix[r][c] - identity[r][c]) for r in range(4) for c in range(4)) > 1e-6:
        raise RuntimeError("The template armature world transform must remain identity (do not parent it to a transformed object).")
    bones = list(arm_obj.data.bones)
    if len(bones) != 46:
        raise RuntimeError("The template armature must contain exactly 46 bones; found %d." % len(bones))
    by_index = {}
    for bone in bones:
        if "ininja_bone_index" not in bone or "ininja_native_name" not in bone or "ininja_parent_index" not in bone or "ininja_expected_blender_name" not in bone:
            raise RuntimeError("Bone '%s' is missing I-Ninja template metadata." % bone.name)
        if bone.name != str(bone["ininja_expected_blender_name"]):
            raise RuntimeError("Template bone '%s' was renamed; keep its unique Blender display name unchanged." % bone.name)
        index = int(bone["ininja_bone_index"])
        if index < 0 or index >= 46 or index in by_index:
            raise RuntimeError("The armature has a duplicate or out-of-range I-Ninja bone index.")
        by_index[index] = bone
    if set(by_index) != set(range(46)):
        raise RuntimeError("The armature is missing one or more I-Ninja bones.")
    for i in range(46):
        bone = by_index[i]
        imported = json.loads(str(bone.get("ininja_imported_matrix_local", "[]")))
        current = _inichar_matrix_rows(bone.matrix_local)
        if len(imported) != 4 or max(abs(float(imported[r][c]) - current[r][c]) for r in range(4) for c in range(4)) > 1e-5:
            raise RuntimeError("Bone '%s' has been edited in Rest Position. Use the supplied rig as the template; pose/animate it in Pose Mode instead." % bone.name)
        parent_index = int(bone["ininja_parent_index"])
        if i == 0:
            if bone.parent is not None:
                raise RuntimeError("The Scene Root bone must remain the hierarchy root.")
        elif bone.parent is None or int(bone.parent.get("ininja_bone_index", -1)) != parent_index:
            raise RuntimeError("Bone '%s' no longer has its template parent." % bone.name)
    return arm_obj, by_index


def _inichar_reduce_weight_pairs(active, limit=3):
    """Keep the strongest influences and return normalised (bone_index, weight) pairs.

    This helper intentionally has no Blender dependencies so its weight-selection
    behaviour can be regression-tested outside Blender. Ties are resolved by
    ascending stable game bone index for deterministic exports.
    """
    prepared = []
    for bone_index, weight in active:
        bone_index = int(bone_index)
        weight = float(weight)
        if bone_index < 0 or not math.isfinite(weight) or weight <= 0.0:
            raise RuntimeError("Skin influences must have a non-negative bone index and finite positive weight.")
        prepared.append((bone_index, weight))
    if not prepared:
        raise RuntimeError("Every exported vertex needs at least one positive bone influence.")
    if limit < 1:
        raise RuntimeError("The skin influence limit must be at least one.")

    prepared.sort(key=lambda item: (-item[1], item[0]))
    original_count = len(prepared)
    original_total = sum(weight for _, weight in prepared)
    if not math.isfinite(original_total) or original_total <= 1e-8:
        raise RuntimeError("Vertex has an invalid total skin weight.")

    kept = prepared[:limit]
    dropped = prepared[limit:]
    kept_total = sum(weight for _, weight in kept)
    if not math.isfinite(kept_total) or kept_total <= 1e-8:
        raise RuntimeError("Vertex has no usable skin weight after influence limiting.")

    normalised = [(bone_index, weight / kept_total) for bone_index, weight in kept]
    dropped_total = sum(weight for _, weight in dropped)
    return normalised, {
        "originalInfluenceCount": original_count,
        "droppedInfluenceCount": len(dropped),
        "droppedWeightFraction": dropped_total / original_total if original_total > 0.0 else 0.0,
    }


def _ininja_material_from_slots(material_slots, slot_index):
    """Resolve a polygon material index against the evaluated object's effective slots."""
    try:
        index = int(slot_index)
    except (TypeError, ValueError):
        return None
    if index < 0 or index >= len(material_slots):
        return None
    return getattr(material_slots[index], "material", None)


class EXPORT_SCENE_OT_ininja_character(bpy.types.Operator, ExportHelper):
    bl_idname = "export_scene.ininja_character"
    bl_label = "Export I-Ninja Rigged Character"
    bl_options = {"PRESET"}
    filename_ext = ".inichar"
    filter_glob: StringProperty(default="*.inichar", options={"HIDDEN"})
    selected_only: BoolProperty(name="Selected Meshes Only", default=True, description="Export selected meshes bound to the imported I-Ninja rig")
    limit_influences: BoolProperty(
        name="Limit to 3 strongest influences",
        default=True,
        description="For vertices with more than three weights, keep the three strongest and renormalise them. Disable to make excess influences an export error.",
    )

    def draw(self, context):
        self.layout.prop(self, "selected_only")
        self.layout.prop(self, "limit_influences")
        self.layout.label(text="The PC character format supports at most 3 non-zero bone weights per vertex.")
        self.layout.label(text="When enabled, weaker extra weights are dropped and the remaining weights are renormalised.")
        self.layout.label(text="Keep the armature in Rest Position and its rest pose unchanged.")

    def execute(self, context):
        import tempfile
        try:
            arm_obj, bones_by_index = _inichar_find_armature(context)
            candidates = []
            for obj in context.scene.objects:
                if obj.type != "MESH" or not obj.visible_get():
                    continue
                mods = [m for m in obj.modifiers if m.type == "ARMATURE" and m.object == arm_obj]
                if not mods:
                    continue
                if any(m.type != "ARMATURE" for m in obj.modifiers):
                    raise RuntimeError("Mesh '%s' has non-Armature modifiers. Apply or remove them before character export so skin weights stay mapped to source vertices." % obj.name)
                if len(mods) != 1:
                    raise RuntimeError("Mesh '%s' must have exactly one Armature modifier targeting the template rig." % obj.name)
                if len(obj.data.vertices) < 3:
                    raise RuntimeError("Mesh '%s' has fewer than three vertices." % obj.name)
                candidates.append(obj)
            selected = [obj for obj in candidates if obj.select_get()]
            meshes = selected if self.selected_only and selected else candidates
            if not meshes:
                raise RuntimeError("No visible mesh is bound to the imported I-Ninja rig. Add an Armature modifier and vertex groups first.")
            skin_weights_by_mesh = {}
            weight_reduction_stats = {
                "verticesProcessed": 0,
                "verticesReducedToThree": 0,
                "influencesDropped": 0,
                "maxOriginalInfluences": 0,
                "maxDroppedWeightFraction": 0.0,
            }
            for obj in meshes:
                group_names = {g.index: g.name for g in obj.vertex_groups}
                mesh_weights = {}
                for vertex in obj.data.vertices:
                    active = []
                    for assignment in vertex.groups:
                        weight = float(assignment.weight)
                        if not math.isfinite(weight):
                            raise RuntimeError("Mesh '%s' vertex %d has a non-finite bone weight." % (obj.name, vertex.index))
                        if weight <= 1e-6:
                            continue
                        group_name = group_names.get(assignment.group)
                        if group_name not in arm_obj.data.bones:
                            raise RuntimeError("Mesh '%s' vertex %d uses group '%s', which is not a bone in the I-Ninja rig." % (obj.name, vertex.index, group_name))
                        bone = arm_obj.data.bones[group_name]
                        if not bool(bone.use_deform):
                            raise RuntimeError("Mesh '%s' is weighted to non-deform bone '%s'." % (obj.name, group_name))
                        active.append((int(bone["ininja_bone_index"]), weight))
                    if not active:
                        raise RuntimeError("Mesh '%s' has an unweighted vertex (%d). Every exported vertex needs at least one bone influence." % (obj.name, vertex.index))
                    original_count = len(active)
                    if original_count > 3 and not self.limit_influences:
                        raise RuntimeError(
                            "Mesh '%s' vertex %d has %d influences. Enable 'Limit to 3 strongest influences' or reduce the weights manually in Blender."
                            % (obj.name, vertex.index, original_count)
                        )
                    try:
                        normalised, reduction = _inichar_reduce_weight_pairs(active, 3)
                    except RuntimeError as exc:
                        raise RuntimeError("Mesh '%s' vertex %d: %s" % (obj.name, vertex.index, exc))
                    mesh_weights[int(vertex.index)] = normalised
                    weight_reduction_stats["verticesProcessed"] += 1
                    weight_reduction_stats["maxOriginalInfluences"] = max(weight_reduction_stats["maxOriginalInfluences"], original_count)
                    if reduction["droppedInfluenceCount"]:
                        weight_reduction_stats["verticesReducedToThree"] += 1
                        weight_reduction_stats["influencesDropped"] += reduction["droppedInfluenceCount"]
                        weight_reduction_stats["maxDroppedWeightFraction"] = max(
                            weight_reduction_stats["maxDroppedWeightFraction"], reduction["droppedWeightFraction"]
                        )
                skin_weights_by_mesh[obj.as_pointer()] = mesh_weights
            original_pose_position = arm_obj.data.pose_position
            arm_obj.data.pose_position = "REST"
            context.view_layer.update()
            geometry = bytearray()
            mesh_records, materials = [], []
            material_lookup, texture_map, texture_files = {}, {}, {}
            total_vertices, total_triangles, max_influences = 0, 0, 0
            with tempfile.TemporaryDirectory(prefix="ininja_character_") as temp_dir:
                try:
                    depsgraph = context.evaluated_depsgraph_get()
                    for obj in meshes:
                        evaluated = obj.evaluated_get(depsgraph)
                        # MMD atlas materials are explicitly DATA-linked and validated
                        # on the original mesh datablock. Use those canonical slots rather
                        # than evaluated.material_slots: Blender can expose incomplete
                        # evaluated slot wrappers, and the old fallback silently replaced
                        # unresolved pages with one shared default material.
                        is_mmd_atlas_mesh = int(obj.get("ininja_mmd_atlas_count", 0)) > 0
                        expected_mmd_atlas_count = int(obj.get("ininja_mmd_atlas_count", 0)) if is_mmd_atlas_mesh else 0
                        source_material_slots = list(obj.material_slots)
                        if is_mmd_atlas_mesh:
                            mmd_slot_report = _mmd_converter_validate_atlas_material_bindings(
                                obj, expected_mmd_atlas_count, require_all_pages=True
                            )
                            if len(source_material_slots) != expected_mmd_atlas_count:
                                raise RuntimeError(
                                    "MMD atlas exporter found %d source material slots; expected %d."
                                    % (len(source_material_slots), expected_mmd_atlas_count)
                                )
                        mesh = evaluated.to_mesh(preserve_all_data_layers=True, depsgraph=depsgraph)
                        if mesh is None:
                            raise RuntimeError("Could not evaluate mesh '%s'." % obj.name)
                        try:
                            if len(mesh.vertices) != len(obj.data.vertices):
                                raise RuntimeError("Mesh '%s' changed vertex count during evaluation. Apply topology-changing modifiers before export." % obj.name)
                            if is_mmd_atlas_mesh and len(mesh.polygons) != len(obj.data.polygons):
                                raise RuntimeError(
                                    "MMD atlas mesh '%s' changed polygon count during evaluation (%d evaluated, %d source). "
                                    "The exporter cannot safely map PMX atlas page indices."
                                    % (obj.name, len(mesh.polygons), len(obj.data.polygons))
                                )
                            mesh.calc_loop_triangles()
                            uv_layer = mesh.uv_layers.active
                            relative = arm_obj.matrix_world.inverted() @ evaluated.matrix_world
                            normal_matrix = relative.to_3x3().inverted().transposed()
                            by_material = {}
                            mesh_skin_weights = skin_weights_by_mesh[obj.as_pointer()]
                            for tri in mesh.loop_triangles:
                                poly = mesh.polygons[tri.polygon_index]
                                source_poly = obj.data.polygons[tri.polygon_index] if is_mmd_atlas_mesh else poly
                                slot_index = int(source_poly.material_index)
                                if is_mmd_atlas_mesh:
                                    if slot_index < 0 or slot_index >= len(source_material_slots):
                                        raise RuntimeError(
                                            "MMD atlas polygon %d on '%s' references material page %d, but only %d canonical slots exist."
                                            % (tri.polygon_index, obj.name, slot_index, len(source_material_slots))
                                        )
                                    material = getattr(source_material_slots[slot_index], "material", None)
                                    if material is None:
                                        raise RuntimeError(
                                            "MMD atlas polygon %d on '%s' cannot resolve page %d. Canonical slots: %s."
                                            % (
                                                tri.polygon_index, obj.name, slot_index,
                                                ", ".join(
                                                    "%d=%s" % (i, getattr(getattr(slot, "material", None), "name", "<empty>"))
                                                    for i, slot in enumerate(source_material_slots)
                                                ),
                                            )
                                        )
                                    evaluated_slot_index = int(poly.material_index)
                                    if evaluated_slot_index != slot_index:
                                        raise RuntimeError(
                                            "MMD atlas polygon %d on '%s' changed page index during evaluation (%d source, %d evaluated)."
                                            % (tri.polygon_index, obj.name, slot_index, evaluated_slot_index)
                                        )
                                else:
                                    material = _ininja_material_from_slots(source_material_slots, slot_index)
                                    if material is None:
                                        material = bpy.data.materials.get("I-Ninja Default") or bpy.data.materials.new("I-Ninja Default")
                                material_key = material.as_pointer()
                                if material_key not in material_lookup:
                                    material_lookup[material_key] = len(materials)
                                    materials.append(_material_record(material, len(materials), texture_files, texture_map, temp_dir))
                                material_index = material_lookup[material_key]
                                group = by_material.setdefault(material_index, {"vertices": [], "indices": [], "lookup": {}})
                                for loop_index in tri.loops:
                                    loop = mesh.loops[loop_index]
                                    vertex_index = int(loop.vertex_index)
                                    vertex = relative @ mesh.vertices[vertex_index].co
                                    position = _game_vec(vertex)
                                    normal = normal_matrix @ _loop_normal(mesh, loop_index)
                                    normal.normalize()
                                    normal = _game_vec(normal)
                                    uv = _inichar_game_uv(uv_layer.data[loop_index].uv if uv_layer else (0.0, 0.0))
                                    active = mesh_skin_weights.get(vertex_index)
                                    if not active or len(active) > 3:
                                        raise RuntimeError("Mesh '%s' vertex %d has no valid preprocessed skin weights." % (obj.name, vertex_index))
                                    joint_indices = [item[0] for item in active] + [0] * (4 - len(active))
                                    joint_weights = [item[1] for item in active] + [0.0] * (4 - len(active))
                                    values = tuple(float(x) for x in (*position, *normal, *uv))
                                    key = tuple(round(x, 7) for x in values) + tuple(joint_indices) + tuple(round(x, 7) for x in joint_weights)
                                    vi = group["lookup"].get(key)
                                    if vi is None:
                                        vi = len(group["vertices"])
                                        # This is a temporary source-material vertex table. The final
                                        # native parts are compactly re-indexed below by
                                        # _ininja_split_indexed_triangles(), so do not reject a
                                        # large source group merely because it exceeds the final u16
                                        # vertex limit before it has been partitioned.
                                        group["lookup"][key] = vi
                                        group["vertices"].append((values, joint_indices, joint_weights))
                                    group["indices"].append(vi)
                                    max_influences = max(max_influences, len(active))
                            for material_index, group in by_material.items():
                                if not group["indices"]:
                                    continue
                                is_double_sided = bool(materials[material_index].get("doubleSided", False))
                                chunks = list(_ininja_split_indexed_triangles(group["vertices"], group["indices"], is_double_sided))
                                for chunk_index, (part_vertices, part_indices) in enumerate(chunks):
                                    if len(mesh_records) >= ININJA_NATIVE_SKIN_PART_LIMIT:
                                        raise RuntimeError(
                                            "This character needs more than four native skinned mesh parts after safe triangle-strip splitting. "
                                            "The retail Ninja player has four skinned slots; simplify the mesh or reduce material/sidedness sections."
                                        )
                                    if not part_vertices or len(part_vertices) > ININJA_NATIVE_STRIP_INDEX_LIMIT:
                                        raise RuntimeError("A generated character part has an invalid native vertex count.")
                                    while len(geometry) & 3:
                                        geometry.append(0)
                                    vertex_offset = len(geometry)
                                    for values, joint_indices, joint_weights in part_vertices:
                                        geometry.extend(struct.pack("<8f4H4f", *(values + tuple(joint_indices) + tuple(joint_weights))))
                                    while len(geometry) & 1:
                                        geometry.append(0)
                                    index_offset = len(geometry)
                                    for index in part_indices:
                                        if index < 0 or index >= len(part_vertices):
                                            raise RuntimeError("A generated character part contains an out-of-range local index.")
                                        geometry.extend(struct.pack("<H", index))
                                    native_render_triangles = (len(part_indices) // 3) * (2 if is_double_sided else 1)
                                    native_strip_indices = 3 if native_render_triangles == 1 else 5 * native_render_triangles - 2
                                    if native_strip_indices > ININJA_NATIVE_STRIP_INDEX_LIMIT:
                                        raise RuntimeError("A generated character part still exceeds the native 65,535-index strip limit.")
                                    part_suffix = "" if len(chunks) == 1 else " / part %d of %d" % (chunk_index + 1, len(chunks))
                                    mesh_records.append({"name": obj.name + " / " + materials[material_index]["name"] + part_suffix, "material": material_index,
                                                         "vertexOffset": vertex_offset, "vertexCount": len(part_vertices),
                                                         "indexOffset": index_offset, "indexCount": len(part_indices)})
                                    total_vertices += len(part_vertices)
                                    total_triangles += len(part_indices) // 3
                        finally:
                            evaluated.to_mesh_clear()
                finally:
                    arm_obj.data.pose_position = original_pose_position
                    context.view_layer.update()
                if not mesh_records:
                    raise RuntimeError("No triangulated character mesh parts were exported.")
                if len(mesh_records) > ININJA_NATIVE_SKIN_PART_LIMIT:
                    raise RuntimeError("The exported character exceeds Ninja's four native skinned mesh slots.")
                rig_bones = []
                for i in range(46):
                    bone = bones_by_index[i]
                    rig_bones.append({"index": i, "name": str(bone["ininja_native_name"]), "blenderName": bone.name,
                                      "parent": int(bone["ininja_parent_index"]),
                                      "restMatrix": json.loads(str(bone["ininja_expected_world_matrix_row"]))})
                manifest = {
                    "format": "ininja-rigged-character", "version": 1,
                    "name": Path(self.filepath).stem, "coordinateSystem": "i-ninja-y-up", "units": "game-units",
                    "gameUnitScale": 1.0, "geometryFile": "geometry.bin",
                    "vertexLayout": "position3-normal3-uv2-boneIndices4-u16-weights4-f32",
                    "vertexStride": ININJA_CHARACTER_VERTEX_STRIDE, "indexFormat": "uint16-triangles",
                    "rig": {"templateId": str(arm_obj.get("ininja_template_id")), "templateHash": str(arm_obj.get("ininja_template_hash")),
                            "boneCount": 46, "skinInfluenceLimit": 3, "matrixConvention": "row-vector; template bind matrices in armature space", "bones": rig_bones},
                    "meshes": mesh_records, "materials": materials,
                    "stats": {
                        "vertexCount": total_vertices,
                        "triangleCount": total_triangles,
                        "meshPartCount": len(mesh_records),
                        "nativeMeshPartLimit": ININJA_NATIVE_SKIN_PART_LIMIT,
                        "allMeshPartsFitNativeStripLimit": True,
                        "maxInfluences": max_influences,
                        "skinWeightReduction": weight_reduction_stats,
                    },
                    "skinWeightPolicy": {
                        "maxNonZeroInfluences": 3,
                        "reduction": "keep-strongest-three-and-renormalise" if self.limit_influences else "strict",
                    },
                    "exporter": {"name": "I-Ninja Blender Exporter", "version": list(bl_info["version"])}
                }
                with zipfile.ZipFile(str(self.filepath), "w", compression=zipfile.ZIP_STORED) as archive:
                    archive.writestr("manifest.json", json.dumps(manifest, separators=(",", ":"), ensure_ascii=False))
                    archive.writestr("geometry.bin", bytes(geometry))
                    for name, data in texture_files.items():
                        archive.writestr(name, data)
            reduced_count = weight_reduction_stats["verticesReducedToThree"]
            info_message = "Exported %d skinned vertices, %d triangles, %d parts and %d materials." % (total_vertices, total_triangles, len(mesh_records), len(materials))
            if reduced_count:
                max_loss = weight_reduction_stats["maxDroppedWeightFraction"] * 100.0
                info_message += " Reduced %d vertices to their 3 strongest influences; max discarded share %.1f%% per vertex." % (reduced_count, max_loss)
            self.report({"INFO"}, info_message)
            return {"FINISHED"}
        except Exception as exc:
            self.report({"ERROR"}, "Could not export I-Ninja rigged character: %s" % exc)
            return {"CANCELLED"}



# -----------------------------------------------------------------------------
# Mayano PMX -> retail Ninja rig conversion (first supported profile: chibi; Step 208 facing pin)
# -----------------------------------------------------------------------------
# The PMX import itself is delegated to the upstream MMD Tools extension.  This
# operator only performs the I-Ninja-specific retargeting/atlas preparation,
# then calls the existing .inichar exporter so there is a single format writer.


def _mmd_converter_load_map():
    path = Path(__file__).resolve().parent / "templates" / "Mayano-MMD-Bone-Map.json"
    if not path.is_file():
        raise RuntimeError("The bundled Mayano-MMD-Bone-Map.json is missing beside the Blender add-on.")
    data = json.loads(path.read_text(encoding="utf-8"))
    if data.get("schema") != "ininja-mmd-retarget-plan" or int(data.get("schemaVersion", 0)) != 1:
        raise RuntimeError("Unsupported Mayano MMD bone-map schema/version.")
    target = data.get("targetRig", {})
    if target.get("templateId") != ININJA_NINJA_RIG_TEMPLATE_ID or target.get("templateHash") != ININJA_NINJA_RIG_TEMPLATE_HASH:
        raise RuntimeError("The MMD bone map was prepared for a different Ninja rig template.")
    return data


def _mmd_converter_validate_profile(profile):
    if profile.get("conversionStatus", "").startswith("prepared-map"):
        raise RuntimeError("The standard Mayano profile is mapped but not enabled in this first converter release. Use the chibi PMX first.")
    bone_map = profile.get("weightedBoneMap")
    if not isinstance(bone_map, list) or not bone_map:
        raise RuntimeError("The selected MMD profile has no weighted-bone transfer table.")
    by_index, by_name = {}, {}
    for record in bone_map:
        source_index = int(record.get("sourceBoneIndex", -1))
        source_name = str(record.get("sourceBoneName", ""))
        influences = record.get("targetInfluences", [])
        if source_index < 0 or not source_name or source_index in by_index or source_name in by_name:
            raise RuntimeError("The MMD bone map contains a missing or duplicate source-bone entry.")
        if not influences:
            raise RuntimeError("MMD source bone '%s' has no target influence." % source_name)
        total_factor = 0.0
        for influence in influences:
            target_index = int(influence.get("targetBoneIndex", -1))
            factor = float(influence.get("weightFactor", 0.0))
            if target_index not in ININJA_NINJA_SKIN_BONE_INDICES or not math.isfinite(factor) or factor <= 0.0:
                raise RuntimeError("MMD source bone '%s' maps to an invalid/non-deforming Ninja skin joint." % source_name)
            total_factor += factor
        if abs(total_factor - 1.0) > 1e-5:
            raise RuntimeError("MMD source bone '%s' has transfer factors that do not sum to 1." % source_name)
        by_index[source_index] = record
        by_name[source_name] = record
    landmarks = profile.get("fitLandmarks", [])
    if len(landmarks) < 6:
        raise RuntimeError("The selected MMD profile has too few fitting landmarks.")
    for landmark in landmarks:
        if int(landmark.get("targetBoneIndex", -1)) < 0 or int(landmark.get("targetBoneIndex", -1)) >= 46:
            raise RuntimeError("The MMD fit table contains an out-of-range target joint.")
        if float(landmark.get("weight", 0.0)) <= 0.0:
            raise RuntimeError("The MMD fit table contains a non-positive landmark weight.")
    return by_index, by_name


def _mmd_converter_profile(map_data, profile_id, filepath):
    models = map_data.get("models", {})
    if profile_id == "AUTO":
        profile_id = "Mayano-chibi" if "chibi" in Path(filepath).stem.lower() or "chibi" in str(filepath).lower() else "Mayano-chibi"
    if profile_id == "MAYANO_CHIBI":
        key = "Mayano-chibi"
    else:
        key = str(profile_id)
    profile = models.get(key)
    if profile is None:
        raise RuntimeError("No MMD conversion profile named '%s' is bundled." % key)
    by_index, by_name = _mmd_converter_validate_profile(profile)
    return key, profile, by_index, by_name


def _mmd_pose_bone_english_name(pose_bone):
    properties = getattr(pose_bone, "mmd_bone", None)
    name = str(getattr(properties, "name_e", "") or "").strip()
    return name


def _mmd_converter_collect_materials(mesh_objects):
    """Return PMX materials in their original mesh-slot order, deduped by datablock."""
    materials = []
    seen = set()
    for obj in mesh_objects:
        for material in obj.data.materials:
            if material is None:
                continue
            pointer = material.as_pointer()
            if pointer not in seen:
                seen.add(pointer)
                materials.append(material)
    return materials


def _mmd_converter_restore_pmx_material_face_ranges(mesh_objects, pmx_materials, canonical_materials):
    """Rebuild Blender polygon material indices from authoritative PMX face ranges.

    The PMX format stores one contiguous triangle range per material using
    ``material.vertex_count``. MMD Tools creates its material datablocks in
    that same order, but material indices can be lost/rebased by downstream
    mesh operations or Blender object joining. The source PMX ranges are the
    authoritative mapping, so restore them explicitly before atlas baking.

    The current MMD Tools PMX importer creates a single material-split mesh
    object with faces in PMX order. Fail closed if that contract changes rather
    than silently baking every surface with material slot zero.
    """
    objects = list(mesh_objects)
    materials = list(pmx_materials)
    canonical = list(canonical_materials)
    if len(objects) != 1:
        raise RuntimeError(
            "MMD Tools produced %d bound mesh objects; the Mayano converter expects its single PMX mesh object so the original material face ranges remain unambiguous."
            % len(objects)
        )
    if not materials or len(canonical) != len(materials):
        raise RuntimeError(
            "The PMX material table contains %d entries but Blender retained %d canonical material slots."
            % (len(materials), len(canonical))
        )

    face_counts = []
    for material_index, material in enumerate(materials):
        vertex_count = int(getattr(material, "vertex_count", -1))
        if vertex_count < 0 or vertex_count % 3:
            raise RuntimeError(
                "PMX material %d has an invalid triangle vertex_count (%d)."
                % (material_index, vertex_count)
            )
        face_counts.append(vertex_count // 3)

    mesh = objects[0].data
    expected_faces = sum(face_counts)
    if expected_faces != len(mesh.polygons):
        raise RuntimeError(
            "MMD Tools imported %d polygons, but the PMX material face ranges account for %d. "
            "The converter will not guess material assignments."
            % (len(mesh.polygons), expected_faces)
        )
    if len(mesh.materials) != len(materials):
        raise RuntimeError(
            "The imported PMX mesh has %d material slots for %d PMX material ranges."
            % (len(mesh.materials), len(materials))
        )

    polygon_index = 0
    for material_index, face_count in enumerate(face_counts):
        end = polygon_index + face_count
        for polygon in mesh.polygons[polygon_index:end]:
            polygon.material_index = material_index
        polygon_index = end

    used_slots = sorted({int(polygon.material_index) for polygon in mesh.polygons})
    expected_slots = [index for index, face_count in enumerate(face_counts) if face_count]
    if used_slots != expected_slots:
        raise RuntimeError(
            "Restored PMX material assignment uses slots %s; expected %s from the source PMX face ranges."
            % (used_slots, expected_slots)
        )
    return {
        "sourceMaterialCount": len(materials),
        "sourcePolygonCount": len(mesh.polygons),
        "sourceMaterialFaceCounts": face_counts,
        "usedSourceMaterialSlots": used_slots,
        "recoveredFrom": "PMX material.vertex_count ranges",
    }


def _mmd_converter_repair_diffuse_textures(mesh_objects, pmx_filepath, expected_material_count=None, expected_texture_count=None):
    """Resolve every PMX diffuse texture relative to the PMX file and repair mmd_base_tex.

    MMD Tools currently resolves the PMX texture table with Path(path).resolve(),
    which is relative to Blender's process working directory. We set cwd during
    the operator call as well, but this second explicit pass makes the PMX
    relative path authoritative and repairs placeholder images if an import was
    launched from another working directory.
    """
    root = Path(pmx_filepath).resolve().parent
    materials = _mmd_converter_collect_materials(mesh_objects)
    if expected_material_count is not None and len(materials) != int(expected_material_count):
        raise RuntimeError(
            "MMD Tools imported %d unique PMX materials; this profile expects %d. "
            "Refusing to flatten an incomplete material import."
            % (len(materials), int(expected_material_count))
        )

    texture_paths = set()
    material_rows = []
    for material in materials:
        mmd_material = getattr(material, "mmd_material", None)
        rel_path = str(getattr(mmd_material, "texture_rel_path", "") or "").strip()
        if not rel_path:
            raise RuntimeError("PMX material '%s' has no saved diffuse texture path (MMD Tools mmd_material.texture_rel_path is empty)." % material.name)
        normalized = rel_path.replace("\\", "/")
        candidate_path = Path(normalized)
        if not candidate_path.is_absolute():
            candidate_path = root / candidate_path
        candidate_path = candidate_path.resolve()
        if not candidate_path.is_file():
            raise RuntimeError(
                "Diffuse texture '%s' for PMX material '%s' was not found beside the PMX file: %s"
                % (rel_path, material.name, candidate_path)
            )
        image = bpy.data.images.load(str(candidate_path), check_existing=True)
        if image is None or int(image.size[0]) <= 0 or int(image.size[1]) <= 0:
            raise RuntimeError("Blender could not load diffuse texture '%s' for PMX material '%s'." % (candidate_path, material.name))

        if not material.use_nodes:
            material.use_nodes = True
        node_tree = material.node_tree
        base_node = node_tree.nodes.get("mmd_base_tex") if node_tree else None
        if base_node is None and node_tree:
            base_node = node_tree.nodes.new("ShaderNodeTexImage")
            base_node.name = "mmd_base_tex"
            base_node.label = "MMD Diffuse (PMX base texture)"
        if base_node is None:
            raise RuntimeError("Could not create the MMD diffuse image node for material '%s'." % material.name)
        base_node.image = image

        # Keep PMX sidedness explicit even if a Blender/MMD Tools property
        # callback did not update Material.use_backface_culling on import.
        is_double_sided = bool(getattr(mmd_material, "is_double_sided", False))
        material.use_backface_culling = not is_double_sided
        texture_paths.add(str(candidate_path))
        material_rows.append({
            "material": material.name,
            "diffuseTextureRelativePath": normalized,
            "diffuseImage": image.name,
            "doubleSided": is_double_sided,
            "backfaceCulling": bool(material.use_backface_culling),
        })

    if expected_texture_count is not None and len(texture_paths) != int(expected_texture_count):
        raise RuntimeError(
            "The %d imported PMX materials resolve to %d distinct diffuse textures; this profile expects %d. "
            "The conversion has stopped before atlas baking to prevent wrong/white texture pages."
            % (len(materials), len(texture_paths), int(expected_texture_count))
        )
    return {
        "sourceMaterialCount": len(materials),
        "sourceDiffuseTextureCount": len(texture_paths),
        "sourceMaterials": material_rows,
    }


def _mmd_converter_restore_material_order(mesh_obj, canonical_materials):
    """Restore PMX slot order after Blender object joining using material pointers, not names."""
    mesh = mesh_obj.data
    current = list(mesh.materials)
    canonical = list(canonical_materials)
    if not canonical:
        raise RuntimeError("The imported PMX contains no material datablocks to restore after joining.")
    canonical_index = {material.as_pointer(): index for index, material in enumerate(canonical)}
    current_index_to_canonical = []
    for slot_index, material in enumerate(current):
        if material is None or material.as_pointer() not in canonical_index:
            raise RuntimeError("Joined PMX material slot %d does not map to an original PMX material." % slot_index)
        current_index_to_canonical.append(canonical_index[material.as_pointer()])
    for polygon in mesh.polygons:
        old_index = int(polygon.material_index)
        if old_index < 0 or old_index >= len(current_index_to_canonical):
            raise RuntimeError("Joined PMX polygon %d references invalid material slot %d." % (polygon.index, old_index))
        polygon.material_index = current_index_to_canonical[old_index]
    mesh.materials.clear()
    for material in canonical:
        mesh.materials.append(material)
    used_slots = sorted({int(poly.material_index) for poly in mesh.polygons})
    if used_slots and used_slots[-1] >= len(canonical):
        raise RuntimeError("Restored PMX polygon material index exceeds the canonical material table.")
    return {"restoredMaterialCount": len(canonical), "usedSourceMaterialSlots": used_slots}


def _mmd_converter_reverse_face_winding(mesh_obj):
    """Undo the handedness reflection in MMD Tools' xzy coordinate conversion.

    MMD Tools maps PMX positions and custom normals through xzy (determinant -1)
    but keeps each PMX triangle's index order. Reversing each face once restores
    the geometric front-face orientation to the already transformed custom
    normals, which is required when PMX Backface Culling is enabled.
    """
    import bmesh

    mesh = mesh_obj.data
    bm = bmesh.new()
    try:
        bm.from_mesh(mesh)
        faces = list(bm.faces)
        if not faces:
            raise RuntimeError("Imported PMX mesh '%s' has no faces to orient." % mesh_obj.name)
        bmesh.ops.reverse_faces(bm, faces=faces)
        bm.normal_update()
        bm.to_mesh(mesh)
    finally:
        bm.free()
    mesh.update()
    return len(mesh.polygons)


def _mmd_converter_build_target_side_swap(target_bones_by_index):
    """Pair opposite Ninja L/R deform bones, including duplicate finger segments.

    The retail 46-bone template intentionally uses unique Blender display names
    for repeated finger segments (for example ``I_NINJA L Finger4 [bone 19]``).
    Those display-name suffixes are not part of the native bone identity. Pairing
    therefore uses the template's ``ininja_native_name`` metadata, then resolves
    repeated semantic names by their mirrored rest-head positions.

    The 180-degree post-fit game-facing correction mirrors the mesh across X.
    Target joint assignments follow that mirror so each limb remains correctly
    skinned after the geometry rotation.
    """
    groups = {}
    for index, bone in target_bones_by_index.items():
        # _inichar_find_armature() verifies this metadata on every target bone.
        # Prefer it over bone.name: Blender's unique display suffixes include
        # different stable indices on the left and right copies of a finger.
        name = str(bone.get("ininja_native_name", bone.name))
        if " L " in name:
            side, key = "L", name.replace(" L ", " {SIDE} ", 1)
        elif " R " in name:
            side, key = "R", name.replace(" R ", " {SIDE} ", 1)
        else:
            continue
        groups.setdefault(key, {"L": [], "R": []})[side].append((int(index), bone))

    swap = {}
    pairs = []
    for key, sides in groups.items():
        left = list(sides["L"])
        right = list(sides["R"])
        if len(left) != len(right):
            left_desc = ["%s [bone %d]" % (str(bone.get("ininja_native_name", bone.name)), index) for index, bone in left]
            right_desc = ["%s [bone %d]" % (str(bone.get("ininja_native_name", bone.name)), index) for index, bone in right]
            raise RuntimeError(
                "Ninja target rig has unbalanced native left/right bones for '%s' (%d left: %s; %d right: %s)."
                % (key, len(left), ", ".join(left_desc) or "none", len(right), ", ".join(right_desc) or "none")
            )
        candidates = []
        # The shoulder/arm chain is centred a few millimetres left of X=0 in
        # the retail rest rig, whereas the pelvis/legs are centred on X=0.
        # Derive the mirror plane per semantic bone group so this offset does
        # not prevent otherwise exact left/right matching.
        centre_x = (sum(float(bone.head_local.x) for _, bone in left) / max(1, len(left)) +
                    sum(float(bone.head_local.x) for _, bone in right) / max(1, len(right))) * 0.5
        for left_index, left_bone in left:
            left_head = left_bone.head_local
            mirrored = (2.0 * centre_x - float(left_head.x), float(left_head.y), float(left_head.z))
            for right_index, right_bone in right:
                right_head = right_bone.head_local
                distance_sq = sum((mirrored[axis] - float(right_head[axis])) ** 2 for axis in range(3))
                candidates.append((distance_sq, left_index, right_index))
        used_left, used_right = set(), set()
        for distance_sq, left_index, right_index in sorted(candidates):
            if left_index in used_left or right_index in used_right:
                continue
            if distance_sq > 0.001 * 0.001:
                raise RuntimeError(
                    "Could not pair mirrored Ninja bones for '%s' within 0.001 rig units "
                    "(candidate distance %.6g for bones %d and %d)."
                    % (key, math.sqrt(distance_sq), left_index, right_index)
                )
            used_left.add(left_index)
            used_right.add(right_index)
            swap[left_index] = right_index
            swap[right_index] = left_index
            pairs.append((left_index, right_index))
        if len(used_left) != len(left) or len(used_right) != len(right):
            raise RuntimeError("Could not construct a complete left/right Ninja bone pairing for '%s'." % key)
    return swap, pairs


def _mmd_converter_fit_transform(source_armature, target_armature, profile, scale_adjustment, source_yaw_degrees=0.0, target_side_swap=None):
    from mathutils import Matrix, Vector

    target_side_swap = target_side_swap or {}
    yaw_radians = math.radians(float(source_yaw_degrees))
    rotation3 = Matrix.Rotation(yaw_radians, 3, "Z")
    rotation4 = Matrix.Rotation(yaw_radians, 4, "Z")

    source_by_english = {}
    for bone in source_armature.pose.bones:
        english_name = _mmd_pose_bone_english_name(bone)
        if english_name:
            if english_name in source_by_english:
                raise RuntimeError("MMD Tools imported duplicate English bone name '%s'; the retarget map cannot safely disambiguate it." % english_name)
            source_by_english[english_name] = bone

    target_by_index = {}
    for bone in target_armature.data.bones:
        if "ininja_bone_index" in bone:
            target_by_index[int(bone["ininja_bone_index"])] = bone
    if set(target_by_index) != set(range(46)):
        raise RuntimeError("The Ninja target armature does not contain the complete 46-bone template metadata.")

    points = []
    source_hip = target_hip = None
    for landmark in profile["fitLandmarks"]:
        source_name = str(landmark["sourceBoneName"])
        source_bone = source_by_english.get(source_name)
        if source_bone is None:
            raise RuntimeError("MMD Tools did not expose the expected English fit bone '%s'. Check that the PMX file matches the bundled Mayano-chibi profile." % source_name)
        target_index = int(landmark["targetBoneIndex"])
        target_index = int(target_side_swap.get(target_index, target_index))
        target_bone = target_by_index[target_index]
        source_point = source_armature.matrix_world @ source_bone.bone.head_local
        target_point = target_armature.matrix_world @ target_bone.head_local
        weight = float(landmark.get("weight", 1.0))
        points.append((source_point.copy(), target_point.copy(), weight, source_name))
        if source_name == "Hip":
            source_hip, target_hip = source_point.copy(), target_point.copy()
    if source_hip is None or target_hip is None:
        raise RuntimeError("The MMD fit table must contain the Hip anchor.")

    numerator = 0.0
    denominator = 0.0
    for source_point, target_point, weight, source_name in points:
        source_delta = rotation3 @ (source_point - source_hip)
        target_delta = target_point - target_hip
        numerator += weight * source_delta.dot(target_delta)
        denominator += weight * source_delta.length_squared
    if denominator < 1e-10:
        raise RuntimeError("The imported MMD fit landmarks are degenerate; cannot determine a safe uniform scale.")
    fit_scale = (numerator / denominator) * float(scale_adjustment)
    if not math.isfinite(fit_scale) or fit_scale < 0.05 or fit_scale > 20.0:
        raise RuntimeError("The automatic MMD-to-Ninja fit scale %.5g is outside the safe 0.05–20 range." % fit_scale)

    target_error = 0.0
    target_size = 0.0
    for source_point, target_point, weight, source_name in points:
        source_delta = (rotation3 @ (source_point - source_hip)) * fit_scale
        target_delta = target_point - target_hip
        target_error += weight * (source_delta - target_delta).length_squared
        target_size += weight * target_delta.length_squared
    residual = math.sqrt(target_error / max(target_size, 1e-10))
    translation = target_hip - (rotation3 @ source_hip) * fit_scale
    fit_matrix = Matrix.Translation(translation) @ rotation4 @ Matrix.Scale(fit_scale, 4)
    return fit_matrix, fit_scale, residual, len(points)


def _mmd_converter_apply_target_facing_correction(mesh_obj, target_bones_by_index, degrees):
    """Rotate already-retargeted mesh data around the Ninja pelvis in rig space.

    This is intentionally separate from the PMX landmark fit. The fit keeps
    source left/right landmarks aligned to their matching Ninja bones; this
    final game-facing correction is then baked into the target-rig mesh data.
    The matching left/right influence remap is applied during weight transfer.
    """
    from mathutils import Matrix, Vector

    degrees = float(degrees)
    if not math.isfinite(degrees):
        raise RuntimeError("The game-facing correction angle must be finite.")
    wrapped = ((degrees + 180.0) % 360.0) - 180.0
    if abs(wrapped) < 1e-5:
        return {"degrees": 0.0, "pivotBoneIndex": 2, "pivot": [float(v) for v in target_bones_by_index[2].head_local]}
    if abs(abs(wrapped) - 180.0) > 1e-4:
        raise RuntimeError("The Mayano game-facing correction must be 0 or 180 degrees until a verified arbitrary-yaw profile is available.")

    pivot_bone = target_bones_by_index.get(2)
    if pivot_bone is None:
        raise RuntimeError("The Ninja rig has no pelvis bone (index 2) for the game-facing pivot.")
    pivot = Vector(pivot_bone.head_local)
    correction = (
        Matrix.Translation(pivot)
        @ Matrix.Rotation(math.radians(degrees), 4, "Z")
        @ Matrix.Translation(-pivot)
    )
    # The mesh has already been moved into target armature-local coordinates,
    # and its object transform is set to the target armature world matrix.
    # Apply this transform directly to the data so it cannot be cancelled by
    # the source PMX object's imported world transform.
    try:
        mesh_obj.data.transform(correction, shape_keys=True)
    except TypeError:
        # Older Blender API variants may not expose the shape_keys keyword.
        mesh_obj.data.transform(correction)
    mesh_obj.data.update()
    mesh_obj["ininja_mmd_game_facing_correction_degrees"] = degrees
    mesh_obj["ininja_mmd_game_facing_pivot_bone_index"] = 2
    return {
        "degrees": degrees,
        "pivotBoneIndex": 2,
        "pivot": [float(pivot.x), float(pivot.y), float(pivot.z)],
    }


def _mmd_converter_remap_weights(mesh_obj, source_armature, target_armature, map_by_name, map_by_index, target_bones_by_index, target_side_swap=None):
    """Transfer source PMX vertex-group weights to the 33 deforming Ninja joints."""
    target_side_swap = target_side_swap or {}
    bone_index_by_group = {}
    for pose_bone in source_armature.pose.bones:
        english_name = _mmd_pose_bone_english_name(pose_bone)
        if english_name in map_by_name:
            bone_index_by_group[pose_bone.name] = int(map_by_name[english_name]["sourceBoneIndex"])

    group_source_indices = {}
    metadata_group_indices = set()
    for group in mesh_obj.vertex_groups:
        if str(group.name).strip().casefold() in ININJA_MMD_NON_DEFORM_VERTEX_GROUPS:
            metadata_group_indices.add(int(group.index))
            continue
        source_index = bone_index_by_group.get(group.name)
        if source_index is None and group.name in map_by_name:
            source_index = int(map_by_name[group.name]["sourceBoneIndex"])
        if source_index is not None:
            group_source_indices[group.index] = source_index

    old_groups = list(mesh_obj.vertex_groups)
    remapped_vertices = 0
    reduced_vertices = 0
    metadata_assignments_ignored = 0
    max_dropped_share = 0.0
    per_vertex = []
    for vertex in mesh_obj.data.vertices:
        combined = {}
        for assignment in vertex.groups:
            source_weight = float(assignment.weight)
            if source_weight <= 1e-8:
                continue
            group_index = int(assignment.group)
            if group_index in metadata_group_indices:
                metadata_assignments_ignored += 1
                continue
            source_index = group_source_indices.get(group_index)
            if source_index is None:
                group_name = old_groups[group_index].name if group_index < len(old_groups) else "<unknown>"
                raise RuntimeError("Mesh '%s' vertex %d has a positive weight in unmapped MMD group '%s'." % (mesh_obj.name, vertex.index, group_name))
            source_record = map_by_index.get(source_index)
            if source_record is None:
                raise RuntimeError("Mesh '%s' uses source bone index %d, which is not in the retarget map." % (mesh_obj.name, source_index))
            for influence in source_record["targetInfluences"]:
                target_index = int(influence["targetBoneIndex"])
                target_index = int(target_side_swap.get(target_index, target_index))
                combined[target_index] = combined.get(target_index, 0.0) + source_weight * float(influence["weightFactor"])
        if not combined:
            raise RuntimeError("Mesh '%s' vertex %d has no usable MMD skin weights." % (mesh_obj.name, vertex.index))
        ordered = sorted(combined.items(), key=lambda item: (-item[1], item[0]))
        if len(ordered) > 3:
            total_before = sum(weight for _, weight in ordered)
            retained = ordered[:3]
            dropped = sum(weight for _, weight in ordered[3:])
            max_dropped_share = max(max_dropped_share, dropped / max(total_before, 1e-12))
            ordered = retained
            reduced_vertices += 1
        total = sum(weight for _, weight in ordered)
        if total <= 1e-10:
            raise RuntimeError("Mesh '%s' vertex %d has a zero-sum remapped weight set." % (mesh_obj.name, vertex.index))
        normalized = [(index, weight / total) for index, weight in ordered]
        per_vertex.append((int(vertex.index), normalized))
        remapped_vertices += 1

    # Rebuild groups only after every original assignment has been read.
    for group in list(mesh_obj.vertex_groups):
        mesh_obj.vertex_groups.remove(group)
    target_group_objects = {}
    used_target_indices = sorted({index for _, values in per_vertex for index, _ in values})
    for target_index in used_target_indices:
        target_bone = target_bones_by_index.get(target_index)
        if target_bone is None or not bool(target_bone.use_deform):
            raise RuntimeError("Retarget map points to non-deforming Ninja bone %d." % target_index)
        target_group_objects[target_index] = mesh_obj.vertex_groups.new(name=target_bone.name)
    for vertex_index, values in per_vertex:
        for target_index, weight in values:
            target_group_objects[target_index].add([vertex_index], float(weight), "REPLACE")

    return {
        "verticesRemapped": remapped_vertices,
        "verticesReducedToThree": reduced_vertices,
        "maxDroppedWeightFraction": max_dropped_share,
        "metadataGroupsIgnored": len(metadata_group_indices),
        "metadataAssignmentsIgnored": metadata_assignments_ignored,
        "targetBonesUsed": used_target_indices,
    }


def _mmd_material_source_data(material):
    """Read the material's actual PMX diffuse texture, never a sphere/toon image.

    MMD Tools creates a dedicated image node named ``mmd_base_tex`` for the PMX
    diffuse texture. Other image nodes may hold sphere maps, toon maps, or
    unrelated shader inputs. Falling back to the first image node can assign a
    jacket texture to hair, tail, eyes, or mouth, so only use a base-colour-linked
    image when the named MMD diffuse node is unavailable.
    """
    if material is None:
        return (1.0, 1.0, 1.0, 1.0), None

    base = (1.0, 1.0, 1.0, 1.0)
    image = None
    mmd_material = getattr(material, "mmd_material", None)

    # PMX diffuse colour/alpha are retained as the material factor for the
    # imported diffuse texture. MMD sphere and toon textures are not diffuse.
    if mmd_material is not None:
        diffuse = getattr(mmd_material, "diffuse_color", None)
        alpha = getattr(mmd_material, "alpha", None)
        if diffuse is not None:
            base = tuple(float(value) for value in diffuse[:3]) + (
                float(alpha if alpha is not None else 1.0),
            )
    elif not getattr(material, "use_nodes", False):
        try:
            base = tuple(float(value) for value in material.diffuse_color[:4])
        except Exception:
            pass

    node_tree = getattr(material, "node_tree", None) if getattr(material, "use_nodes", False) else None
    if node_tree is not None:
        nodes = node_tree.nodes
        # Canonical base texture node created by current MMD Tools:
        # FnMaterial.create_texture -> mmd_base_tex.
        base_node = nodes.get("mmd_base_tex") if hasattr(nodes, "get") else None
        if base_node is not None and getattr(base_node, "type", None) == "TEX_IMAGE":
            candidate = getattr(base_node, "image", None)
            if candidate is not None:
                image = candidate

        # Non-MMD materials and older MMD node layouts may connect the image
        # through a Principled Base Color graph. Do not search arbitrary images.
        if image is None:
            principled = next((node for node in nodes if node.type == "BSDF_PRINCIPLED"), None)
            if principled:
                base_socket = principled.inputs.get("Base Color")
                pending = [link.from_node for link in node_tree.links if link.to_socket == base_socket]
                visited = set()
                while pending and image is None:
                    node = pending.pop(0)
                    try:
                        pointer = node.as_pointer()
                    except Exception:
                        pointer = id(node)
                    if pointer in visited:
                        continue
                    visited.add(pointer)
                    if node.type == "TEX_IMAGE" and getattr(node, "image", None):
                        image = node.image
                        break
                    for input_socket in getattr(node, "inputs", ()):
                        pending.extend(link.from_node for link in node_tree.links if link.to_socket == input_socket)

    return tuple(max(0.0, min(1.0, float(value))) for value in base[:4]), image

def _mmd_face_detail_treatment(material):
    """Return an opaque bake treatment for the two Mayano face-overlay materials.

    The current native player writer has no runtime alpha/blend-mode support.
    Mayano's eyebrow texture is a conventional RGBA cutout, while its cheek
    texture is an opaque white-background blush map. Bake both against the
    underlying face-skin tone so the generated character remains OPAQUE.
    """
    name = str(getattr(material, "name", "")).lower()
    if "mayu" in name or "eyebrow" in name:
        return "alpha-over-skin"
    if "cheek" in name:
        return "multiply-over-skin"
    return None


def _mmd_face_skin_reference(materials):
    """Sample the centre of the PMX face diffuse image in scene-linear RGB."""
    for material in materials:
        name = str(getattr(material, "name", "")).lower()
        if "face0" not in name or "cheek" in name or "mayu" in name:
            continue
        base, image = _mmd_material_source_data(material)
        if image is None:
            continue
        width, height = int(image.size[0]), int(image.size[1])
        if width <= 0 or height <= 0:
            continue
        pixels = _rgba_pixel_data(image)
        if len(pixels) != width * height * 4:
            continue
        offset = ((height // 2) * width + (width // 2)) * 4
        skin = tuple(
            max(0.0, min(1.0, float(pixels[offset + channel]) * float(base[channel])))
            for channel in range(3)
        )
        return skin, {
            "material": str(getattr(material, "name", "")),
            "image": str(getattr(image, "name", "")),
            "sample": "centre-pixel",
            "linearRgb": list(skin),
        }
    return None, None


def _mmd_composite_face_detail_rgba(rgba, skin_colour, treatment):
    """Bake Mayano's face overlays into an opaque skin-coloured texture pixel.

    Eyebrows: use the source alpha as coverage over face skin, avoiding black or
    empty cutout pixels when the runtime ignores texture alpha.
    Cheeks: treat white as the neutral element of a multiplicative blush map,
    tinting the underlying skin while preserving the soft pink shading.
    """
    alpha = max(0.0, min(1.0, float(rgba[3])))
    if treatment == "alpha-over-skin":
        rgb = [
            float(rgba[channel]) * alpha + float(skin_colour[channel]) * (1.0 - alpha)
            for channel in range(3)
        ]
    elif treatment == "multiply-over-skin":
        rgb = [
            float(skin_colour[channel]) * (1.0 + (float(rgba[channel]) - 1.0) * alpha)
            for channel in range(3)
        ]
    else:
        raise RuntimeError("Unknown Mayano face-detail treatment: %s" % treatment)
    return [max(0.0, min(1.0, value)) for value in rgb] + [1.0]


def _mmd_sample_rgba(pixels, width, height, u, v, base_colour):
    u = max(0.0, min(1.0, float(u)))
    v = max(0.0, min(1.0, float(v)))
    x = u * max(0, width - 1)
    y = v * max(0, height - 1)
    x0, y0 = int(math.floor(x)), int(math.floor(y))
    x1, y1 = min(width - 1, x0 + 1), min(height - 1, y0 + 1)
    fx, fy = x - x0, y - y0
    def pixel(px, py):
        offset = (py * width + px) * 4
        return pixels[offset:offset + 4]
    a, b = pixel(x0, y0), pixel(x1, y0)
    c, d = pixel(x0, y1), pixel(x1, y1)
    result = []
    for channel in range(4):
        low = a[channel] * (1.0 - fx) + b[channel] * fx
        high = c[channel] * (1.0 - fx) + d[channel] * fx
        result.append((low * (1.0 - fy) + high * fy) * base_colour[channel])
    return result


def _mmd_converter_restore_atlas_page_assignments(mesh_obj, page_by_polygon, expected_page_count):
    """Restore per-polygon atlas page indices after rebuilding Mesh.materials.

    Blender can clamp/reset polygon.material_index values while the mesh material
    slot table is cleared and repopulated. The atlas baker therefore caches the
    intended page for every polygon before replacing slots, then reapplies those
    values only after all new page materials have been appended.
    """
    mesh = mesh_obj.data
    polygons = list(mesh.polygons)
    expected_page_count = int(expected_page_count)
    assignments = {int(key): int(value) for key, value in dict(page_by_polygon).items()}
    polygon_ids = {int(polygon.index) for polygon in polygons}
    if set(assignments) != polygon_ids:
        missing = sorted(polygon_ids - set(assignments))
        unexpected = sorted(set(assignments) - polygon_ids)
        raise RuntimeError(
            "Atlas page restoration on '%s' does not cover the current mesh polygons "
            "(missing polygon indices: %s; unexpected indices: %s)."
            % (mesh_obj.name, missing[:12], unexpected[:12])
        )

    for polygon in polygons:
        page = assignments[int(polygon.index)]
        if page < 0 or page >= expected_page_count:
            raise RuntimeError(
                "Atlas page restoration on '%s' found page %d for polygon %d; "
                "valid pages are 0 through %d."
                % (mesh_obj.name, page, polygon.index, expected_page_count - 1)
            )
        polygon.material_index = page

    # Ensure the data-block has flushed the restored material indices before
    # the next validation or evaluated export reads it.
    mesh.update()
    polygon_counts = {}
    for polygon in mesh.polygons:
        page = int(polygon.material_index)
        polygon_counts[page] = polygon_counts.get(page, 0) + 1
    expected_pages = list(range(expected_page_count))
    used_pages = sorted(polygon_counts)
    if used_pages != expected_pages:
        raise RuntimeError(
            "Restored MMD atlas page usage on '%s' is incomplete: polygon counts by page "
            "are %s; expected pages %s."
            % (mesh_obj.name, json.dumps(polygon_counts, sort_keys=True), expected_pages)
        )
    return {
        "usedAtlasPageIndices": used_pages,
        "polygonCountsByAtlasPage": {str(key): int(value) for key, value in sorted(polygon_counts.items())},
        "restoredPolygonCount": len(polygons),
    }


def _mmd_converter_validate_atlas_material_bindings(mesh_obj, expected_count, require_all_pages=True):
    """Validate atlas page indices against the mesh datablock's effective material slots.

    For converted MMD characters the mesh datablock is the source of truth:
    every polygon page index must resolve to a unique, non-null, DATA-linked
    material slot. This deliberately does not consult evaluated Object slots,
    which may return incomplete/stale slot wrappers on some Blender builds.
    """
    expected_count = int(expected_count)
    data_materials = list(mesh_obj.data.materials)
    object_slots = list(mesh_obj.material_slots)
    if len(data_materials) != expected_count:
        raise RuntimeError(
            "MMD atlas binding mismatch on '%s': mesh datablock has %d materials; expected %d."
            % (mesh_obj.name, len(data_materials), expected_count)
        )
    if len(object_slots) != expected_count:
        raise RuntimeError(
            "MMD atlas binding mismatch on '%s': Blender exposes %d object material slots; expected %d."
            % (mesh_obj.name, len(object_slots), expected_count)
        )

    material_names = []
    material_pointers = []
    for index, (data_material, slot) in enumerate(zip(data_materials, object_slots)):
        slot_material = getattr(slot, "material", None)
        slot_link = str(getattr(slot, "link", "DATA")).upper()
        if slot_link != "DATA":
            raise RuntimeError(
                "MMD atlas slot %d ('%s') on '%s' is linked to %s, not DATA."
                % (index, getattr(slot_material, "name", "<empty>"), mesh_obj.name, slot_link)
            )
        if data_material is None or slot_material is None:
            raise RuntimeError(
                "MMD atlas slot %d on '%s' has no material (mesh datablock: %s; object slot: %s)."
                % (
                    index, mesh_obj.name,
                    getattr(data_material, "name", "<empty>"),
                    getattr(slot_material, "name", "<empty>"),
                )
            )
        data_pointer = data_material.as_pointer()
        slot_pointer = slot_material.as_pointer()
        if data_pointer != slot_pointer:
            raise RuntimeError(
                "MMD atlas slot %d on '%s' resolves to '%s' but the mesh datablock stores '%s'."
                % (index, mesh_obj.name, slot_material.name, data_material.name)
            )
        material_names.append(str(data_material.name))
        material_pointers.append(data_pointer)

    if len(set(material_pointers)) != expected_count:
        duplicates = sorted({
            name for name in material_names
            if material_names.count(name) > 1
        })
        raise RuntimeError(
            "MMD atlas pages on '%s' do not resolve to %d unique materials (slots: %s; duplicate names: %s)."
            % (mesh_obj.name, expected_count, ", ".join(material_names), ", ".join(duplicates) or "unknown")
        )

    polygon_counts = {}
    for polygon in mesh_obj.data.polygons:
        page = int(polygon.material_index)
        polygon_counts[page] = polygon_counts.get(page, 0) + 1
        if page < 0 or page >= expected_count:
            raise RuntimeError(
                "MMD polygon %d on '%s' references atlas page %d, outside the %d material slots."
                % (polygon.index, mesh_obj.name, page, expected_count)
            )
    used_pages = sorted(polygon_counts)
    expected_pages = list(range(expected_count))
    if require_all_pages and used_pages != expected_pages:
        raise RuntimeError(
            "MMD atlas page usage on '%s' is incomplete: polygon counts by page are %s; expected pages %s."
            % (mesh_obj.name, json.dumps(polygon_counts, sort_keys=True), expected_pages)
        )
    return {
        "expectedAtlasMaterialCount": expected_count,
        "dataMaterialCount": len(data_materials),
        "objectMaterialSlotCount": len(object_slots),
        "materialNames": material_names,
        "usedPageIndices": used_pages,
        "polygonCountsByPage": {str(key): int(value) for key, value in sorted(polygon_counts.items())},
        "slotsLinkedToData": True,
    }


def _mmd_converter_force_data_linked_material_slots(mesh_obj):
    """Make mesh material indices resolve to the material datablock's slots.

    MMD Tools can leave object-linked overrides on imported material slots.
    The atlas baker replaces Mesh.materials, so those overrides must not keep
    taking precedence when the evaluated character is exported.
    """
    for index, slot in enumerate(list(mesh_obj.material_slots)):
        try:
            if getattr(slot, "link", "DATA") != "DATA":
                slot.link = "DATA"
        except Exception as exc:
            raise RuntimeError(
                "Could not make atlas material slot %d data-linked: %s"
                % (index, exc)
            )
    slots = list(mesh_obj.material_slots)
    data_material_count = len(mesh_obj.data.materials)
    if len(slots) != data_material_count:
        raise RuntimeError(
            "The character has %d effective material slots but its mesh datablock "
            "contains %d atlas materials after baking."
            % (len(slots), data_material_count)
        )
    object_linked = [
        index for index, slot in enumerate(slots)
        if getattr(slot, "link", "DATA") != "DATA"
    ]
    if object_linked:
        raise RuntimeError(
            "Atlas material slots %s are still object-linked; refusing to export "
            "a potentially collapsed material set."
            % ", ".join(str(index) for index in object_linked)
        )
    return len(slots)


def _mmd_converter_bake_atlases(mesh_obj, atlas_size=ININJA_TEXTURE_MAX_DIMENSION):
    """Pack up to 16 PMX materials into <=4 1024px diffuse atlases."""
    atlas_size = int(atlas_size)
    if (atlas_size < ININJA_TEXTURE_MIN_DIMENSION
            or atlas_size > ININJA_TEXTURE_MAX_DIMENSION
            or atlas_size & (atlas_size - 1)):
        raise RuntimeError(
            "MMD diffuse atlas size must be a power of two between %d and %d pixels."
            % (ININJA_TEXTURE_MIN_DIMENSION, ININJA_TEXTURE_MAX_DIMENSION)
        )
    from array import array

    mesh = mesh_obj.data
    uv_layer = mesh.uv_layers.active
    if uv_layer is None:
        raise RuntimeError("The imported PMX mesh has no active UV map; the converter will not invent UV coordinates.")
    if not mesh.polygons:
        raise RuntimeError("The imported PMX mesh contains no polygons.")

    source_materials = list(mesh.materials)
    used_slots = sorted({int(poly.material_index) for poly in mesh.polygons})
    if not used_slots:
        raise RuntimeError("The imported PMX mesh has no material-assigned polygons.")

    placeholder = None
    slot_to_material = {}
    unique_materials = []
    material_pointer_to_index = {}
    for slot_index in used_slots:
        material = source_materials[slot_index] if 0 <= slot_index < len(source_materials) else None
        if material is None:
            if placeholder is None:
                placeholder = bpy.data.materials.new("MMD Missing Diffuse Material")
                placeholder.diffuse_color = (1.0, 1.0, 1.0, 1.0)
            material = placeholder
        pointer = material.as_pointer()
        if pointer not in material_pointer_to_index:
            material_pointer_to_index[pointer] = len(unique_materials)
            unique_materials.append(material)
        slot_to_material[slot_index] = material_pointer_to_index[pointer]

    material_page_layout, page_double_sided, page_count = _mmd_converter_material_page_layout(unique_materials, 4)
    if page_count < 1 or page_count > 4:
        raise RuntimeError(
            "The PMX needs %d sidedness-aware diffuse atlas pages; the native Ninja character has four skinned render-part slots. "
            "Reduce the number of source materials or make their Backface Culling settings consistent." % page_count
        )

    page_tiles = {}
    alpha_sources = []
    face_detail_materials = {}
    for index, material in enumerate(unique_materials):
        treatment = _mmd_face_detail_treatment(material)
        if treatment is not None:
            face_detail_materials[index] = treatment
    face_skin_colour = None
    face_skin_reference = None
    if face_detail_materials:
        face_skin_colour, face_skin_reference = _mmd_face_skin_reference(unique_materials)
        if face_skin_colour is None:
            names = ", ".join(str(unique_materials[index].name) for index in sorted(face_detail_materials))
            raise RuntimeError(
                "Mayano face overlay material(s) %s need a face0 diffuse image to bake safely against skin; "
                "the converter will not export their white/transparent backgrounds as opaque." % names
            )
    face_detail_treatments = []
    handled_alpha_sources = set()
    for index, material in enumerate(unique_materials):
        page, tile = material_page_layout[index]
        base, image = _mmd_material_source_data(material)
        treatment = face_detail_materials.get(index)
        if treatment and image is None:
            raise RuntimeError(
                "Mayano face overlay material '%s' is missing its diffuse image; "
                "the converter will not replace the eyebrow/blush detail with a flat colour." % material.name
            )
        source_pixels = None
        source_width = source_height = 1
        if image is not None:
            if int(image.size[0]) <= 0 or int(image.size[1]) <= 0:
                try:
                    image.reload()
                except Exception:
                    pass
            source_width, source_height = int(image.size[0]), int(image.size[1])
            if source_width <= 0 or source_height <= 0:
                raise RuntimeError("Diffuse image '%s' for material '%s' could not be loaded." % (image.name, material.name))
            source_pixels = _rgba_pixel_data(image)
            if len(source_pixels) != source_width * source_height * 4:
                raise RuntimeError("Diffuse image '%s' returned an invalid pixel buffer." % image.name)
            if any(source_pixels[offset] < 0.999 for offset in range(3, len(source_pixels), 4)):
                alpha_sources.append(image.name)
        if treatment:
            face_detail_treatments.append({
                "material": str(getattr(material, "name", "")),
                "mode": treatment,
                "texture": str(getattr(image, "name", "")) if image is not None else None,
            })
            if treatment == "alpha-over-skin" and image is not None:
                handled_alpha_sources.add(str(image.name))
        cell_size = atlas_size // 2
        gutter = 3
        max_inner = cell_size - 2 * gutter - 8
        ratio = min(float(max_inner) / float(source_width), float(max_inner) / float(source_height))
        dest_width = max(1, min(max_inner, int(round(source_width * ratio))))
        dest_height = max(1, min(max_inner, int(round(source_height * ratio))))
        cell_x = (tile % 2) * cell_size
        cell_y = (tile // 2) * cell_size
        dest_x = cell_x + (cell_size - dest_width) // 2
        dest_y = cell_y + (cell_size - dest_height) // 2
        page_tiles[index] = {
            "page": page, "tile": tile, "x": dest_x, "y": dest_y,
            "width": dest_width, "height": dest_height,
            "base": base, "image": image, "pixels": source_pixels,
            "sourceWidth": source_width, "sourceHeight": source_height,
        }

    page_materials = []
    atlas_image_names = []
    for page in range(page_count):
        atlas = bpy.data.images.new("Mayano Chibi Diffuse Atlas %02d" % (page + 1), width=atlas_size, height=atlas_size, alpha=True, float_buffer=False)
        try:
            atlas.colorspace_settings.name = "sRGB"
        except Exception:
            pass
        atlas_pixels = array("f", [0.0]) * (atlas_size * atlas_size * 4)
        # Keep fully transparent margins clear; OPAQUE is applied to the output
        # material because that is the only material mode the current game writer
        # accepts. Alpha is nevertheless retained in the TGA for diagnostics.
        for material_index, tile_data in page_tiles.items():
            if int(tile_data["page"]) != page:
                continue
            x0, y0 = int(tile_data["x"]), int(tile_data["y"])
            dw, dh = int(tile_data["width"]), int(tile_data["height"])
            gutter = 3
            for py in range(y0 - gutter, y0 + dh + gutter):
                sy = max(0, min(dh - 1, py - y0))
                v = (sy + 0.5) / float(dh)
                for px in range(x0 - gutter, x0 + dw + gutter):
                    sx = max(0, min(dw - 1, px - x0))
                    u = (sx + 0.5) / float(dw)
                    if tile_data["pixels"] is None:
                        rgba = [tile_data["base"][0], tile_data["base"][1], tile_data["base"][2], tile_data["base"][3]]
                    else:
                        rgba = _mmd_sample_rgba(tile_data["pixels"], tile_data["sourceWidth"], tile_data["sourceHeight"], u, v, tile_data["base"])
                    treatment = face_detail_materials.get(material_index)
                    if treatment:
                        rgba = _mmd_composite_face_detail_rgba(rgba, face_skin_colour, treatment)
                    offset = (py * atlas_size + px) * 4
                    atlas_pixels[offset:offset + 4] = array("f", rgba)
        atlas.pixels.foreach_set(atlas_pixels)
        atlas.update()
        try:
            atlas.pack()
        except Exception:
            pass
        atlas_image_names.append(atlas.name)

        material = bpy.data.materials.new("Mayano Chibi Atlas Material %02d" % (page + 1))
        material.use_nodes = True
        nodes = material.node_tree.nodes
        nodes.clear()
        output = nodes.new("ShaderNodeOutputMaterial")
        output.location = (420, 0)
        shader = nodes.new("ShaderNodeBsdfPrincipled")
        shader.location = (120, 0)
        shader.inputs["Base Color"].default_value = (1.0, 1.0, 1.0, 1.0)
        image_node = nodes.new("ShaderNodeTexImage")
        image_node.image = atlas
        image_node.location = (-220, 0)
        material.node_tree.links.new(image_node.outputs["Color"], shader.inputs["Base Color"])
        material.node_tree.links.new(shader.outputs["BSDF"], output.inputs["Surface"])
        material.diffuse_color = (1.0, 1.0, 1.0, 1.0)
        # Respect the source PMX/MMD material's Blender Backface Culling setting.
        # Atlas pages are grouped by sidedness so all four tiles remain exact.
        material.use_backface_culling = not bool(page_double_sided[page])
        material["ininja_alpha_mode"] = "OPAQUE"
        material["ininja_double_sided"] = bool(page_double_sided[page])
        material["ininja_mmd_atlas_page"] = int(page)
        page_materials.append(material)

    # Rewrite the active UV layer and cache each polygon's target page. Do not
    # assign material_index yet: rebuilding Mesh.materials below can clamp/reset
    # those indices on Blender versions that normalize polygons on slot removal.
    page_by_polygon = {}
    for polygon in mesh.polygons:
        source_slot = int(polygon.material_index)
        unique_index = slot_to_material.get(source_slot)
        if unique_index is None:
            raise RuntimeError("Polygon %d references an unmapped PMX material slot %d." % (polygon.index, source_slot))
        tile_data = page_tiles[unique_index]
        for loop_index in polygon.loop_indices:
            uv = uv_layer.data[loop_index].uv
            u, v = float(uv.x), float(uv.y)
            if u < -0.001 or u > 1.001 or v < -0.001 or v > 1.001:
                raise RuntimeError("PMX UV (%0.4f, %0.4f) is outside [0,1]. This material uses repeat/wrap UVs; unwrap it in Blender before atlas packing rather than silently changing the texture." % (u, v))
            u = max(0.0, min(1.0, u))
            v = max(0.0, min(1.0, v))
            uv.x = (tile_data["x"] + u * tile_data["width"]) / float(atlas_size)
            uv.y = (tile_data["y"] + v * tile_data["height"]) / float(atlas_size)
        page_by_polygon[int(polygon.index)] = int(tile_data["page"])

    # Drop any importer-owned object-level material overrides before replacing
    # the data table, otherwise evaluated export can keep seeing stale slots.
    _mmd_converter_force_data_linked_material_slots(mesh_obj)
    mesh.materials.clear()
    for material in page_materials:
        mesh.materials.append(material)
    effective_atlas_slot_count = _mmd_converter_force_data_linked_material_slots(mesh_obj)
    if effective_atlas_slot_count != len(page_materials):
        raise RuntimeError(
            "Atlas baking generated %d pages but the character exposes %d data-linked material slots."
            % (len(page_materials), effective_atlas_slot_count)
        )

    # Restore material indices only after all three atlas slots exist. This is
    # the critical ordering fix for the observed all-polygons-on-page-zero bug.
    atlas_page_usage = _mmd_converter_restore_atlas_page_assignments(
        mesh_obj, page_by_polygon, page_count
    )

    return {
        "sourceMaterialCount": len(unique_materials),
        "atlasCount": page_count,
        "atlasPageSidedness": {str(page): ("double-sided" if is_double else "single-sided") for page, is_double in sorted(page_double_sided.items())},
        "atlasResolution": atlas_size,
        "atlasImages": atlas_image_names,
        "effectiveMaterialSlotCount": effective_atlas_slot_count,
        "materialSlotsLinkedToData": True,
        "atlasPageUsage": atlas_page_usage,
        "sourceTexturesWithAlpha": sorted(set(alpha_sources)),
        "faceDetailTreatments": face_detail_treatments,
        "faceSkinReference": face_skin_reference,
        "handledAlphaSources": sorted(handled_alpha_sources),
        "unhandledAlphaSources": sorted(set(alpha_sources) - handled_alpha_sources),
    }


def _mmd_converter_remove_named_object(object_name, expected_type=None):
    """Remove a live Blender object by name without touching stale RNA wrappers.

    Blender invalidates an Object RNA wrapper as soon as that object is removed
    (for example, when ``object.join`` consumes source meshes).  Re-resolve the
    name against bpy.data.objects at cleanup time instead of retaining and
    inspecting references captured before destructive operators.
    """
    obj = bpy.data.objects.get(str(object_name))
    if obj is None:
        return False
    if expected_type is not None and obj.type != expected_type:
        return False
    bpy.data.objects.remove(obj, do_unlink=True)
    return True


def _mmd_converter_get_or_create_target_rig(context):
    candidates = [obj for obj in context.scene.objects if obj.type == "ARMATURE" and obj.get("ininja_template_id") == ININJA_NINJA_RIG_TEMPLATE_ID]
    legacy_candidates = [obj for obj in context.scene.objects if obj.type == "ARMATURE" and obj.get("ininja_template_id") in ININJA_SUPPORTED_RIG_TEMPLATES and obj.get("ininja_template_id") != ININJA_NINJA_RIG_TEMPLATE_ID]
    if legacy_candidates:
        raise RuntimeError("The scene contains a legacy I-Ninja rig. Remove it and let the converter import the exact retail Ninja 46-bone v2 template.")
    if len(candidates) > 1:
        raise RuntimeError("The scene contains more than one I-Ninja v2 template armature. Keep exactly one before converting an MMD model.")
    if candidates:
        armature, bones = _inichar_find_armature(context)
        if armature.get("ininja_template_hash") != ININJA_NINJA_RIG_TEMPLATE_HASH:
            raise RuntimeError("The existing I-Ninja rig does not match the exact v2 template required by the Mayano map.")
        return armature, bones, False
    template_path = Path(__file__).resolve().parent / "templates" / "Ninja-Player-Rig-46.inirit"
    if not template_path.is_file():
        raise RuntimeError("The bundled retail Ninja 46-bone .inirit template is missing.")
    result = bpy.ops.import_scene.ininja_rig_template("EXEC_DEFAULT", filepath=str(template_path))
    if "FINISHED" not in result:
        raise RuntimeError("Could not create the target Ninja rig from the bundled .inirit template.")
    armature, bones = _inichar_find_armature(context)
    return armature, bones, True


def _mmd_converter_find_enabled_pmx_parser(addons, import_module):
    """Resolve MMD Tools' PMX parser through its enabled Blender add-on module.

    Blender 4.2+ extensions are imported from ``bl_ext.<repository>.<id>``,
    while legacy installations keep the plain ``mmd_tools`` module name.
    The operator namespace remains ``bpy.ops.mmd_tools`` in both cases.
    """
    enabled_modules = []
    if addons is not None:
        try:
            enabled_modules.extend(str(name) for name in addons.keys())
        except Exception:
            pass
        try:
            for addon in addons:
                module_name = getattr(addon, "module", None)
                if module_name:
                    enabled_modules.append(str(module_name))
        except Exception:
            pass

    candidates = []
    for module_name in enabled_modules:
        is_legacy_module = module_name == "mmd_tools"
        is_extension_module = (
            module_name.startswith("bl_ext.")
            and module_name.endswith(".mmd_tools")
        )
        if (is_legacy_module or is_extension_module) and module_name not in candidates:
            candidates.append(module_name)

    if not candidates:
        raise RuntimeError(
            "MMD Tools is not enabled. The converter checked Blender's enabled "
            "add-ons for either 'mmd_tools' (legacy) or "
            "'bl_ext.<repository>.mmd_tools' (Extensions). Enable MMD Tools in "
            "Edit > Preferences > Add-ons / Get Extensions, then retry."
        )

    import_errors = []
    for module_name in candidates:
        try:
            parser_module = import_module(module_name + ".core.pmx")
            return module_name, parser_module
        except Exception as exc:
            import_errors.append("%s: %s" % (module_name, exc))

    raise RuntimeError(
        "MMD Tools is enabled as %s, but its PMX parser could not be imported. "
        "Check the MMD Tools installation and Blender compatibility. Import "
        "attempts: %s"
        % (", ".join(repr(name) for name in candidates), "; ".join(import_errors))
    )


class IMPORT_SCENE_OT_ininja_mmd_character(bpy.types.Operator, ImportHelper):
    """Import Mayano-chibi PMX, retarget to the retail Ninja rig, atlas and export .inichar."""
    bl_idname = "import_scene.ininja_mmd_character"
    bl_label = "MMD Character to I-Ninja (.pmx → .inichar)"
    bl_options = {"REGISTER", "UNDO"}
    filename_ext = ".pmx"
    filter_glob: StringProperty(default="*.pmx", options={"HIDDEN"})
    model_profile: EnumProperty(
        name="Model Profile",
        description="The first enabled conversion profile is Mayano-chibi",
        items=[("MAYANO_CHIBI", "Mayano-chibi (supported first profile)", "Retarget the chibi PMX against the retail 46-bone Ninja rig")],
        default="MAYANO_CHIBI",
    )
    import_scale: FloatProperty(name="MMD Import Scale", description="Initial scale passed to MMD Tools before automatic fit", default=0.08, min=0.001, max=10.0, precision=4)
    fit_scale_adjustment: FloatProperty(name="Fit Scale Adjustment", description="Fine uniform scale multiplier after automatic Hip/torso/leg landmark fitting", default=1.0, min=0.5, max=2.0, precision=3)
    output_path: StringProperty(name="Output .inichar", description="Leave blank to write beside the PMX file", subtype="FILE_PATH", default="")

    def draw(self, context):
        self.layout.prop(self, "model_profile")
        self.layout.prop(self, "import_scale")
        self.layout.prop(self, "fit_scale_adjustment")
        self.layout.prop(self, "output_path")
        self.layout.label(text="Imports PMX mesh + armature only; MMD physics and facial morphs are not exported.")
        self.layout.label(text="Retargets to the supplied 46-bone Ninja template and uses the native .inichar writer.")

    def execute(self, context):
        import os
        imported_objects = []
        created_target_rig = False
        target_armature = None
        before_objects = {obj.as_pointer() for obj in bpy.data.objects}
        before_collections = {collection.as_pointer() for collection in bpy.data.collections}
        before_images = {image.as_pointer() for image in bpy.data.images}
        before_materials = {material.as_pointer() for material in bpy.data.materials}
        before_meshes = {mesh.as_pointer() for mesh in bpy.data.meshes}
        before_armatures = {armature.as_pointer() for armature in bpy.data.armatures}
        temporary_output_path = None
        try:
            from mathutils import Matrix
            if tuple(bpy.app.version) < (4, 2, 0):
                raise RuntimeError("The supported MMD Tools extension requires Blender 4.2+. Blender 3.6 needs the legacy MMD Tools 2.x branch, which this converter has not been validated against.")
            import_operator = getattr(bpy.ops, "mmd_tools", None)
            if import_operator is None or not hasattr(import_operator, "import_model"):
                raise RuntimeError("MMD Tools is not enabled. In Blender 4.2+, install it from Edit > Preferences > Get Extensions, then enable MMD Tools and retry.")
            if not self.filepath or not Path(self.filepath).is_file() or Path(self.filepath).suffix.lower() != ".pmx":
                raise RuntimeError("Choose an existing .pmx model file.")

            map_data = _mmd_converter_load_map()
            profile_key, profile, map_by_index, map_by_name = _mmd_converter_profile(map_data, self.model_profile, self.filepath)
            # Read the PMX material table independently of Blender's polygon
            # material_index values. The source PMX defines contiguous ranges
            # for each material via vertex_count; those ranges are restored
            # after MMD import and mesh operations before atlas baking.
            import importlib
            mmd_tools_module, mmd_pmx = _mmd_converter_find_enabled_pmx_parser(
                bpy.context.preferences.addons,
                importlib.import_module,
            )
            source_pmx_model = mmd_pmx.load(str(Path(self.filepath).resolve()))
            if len(source_pmx_model.materials) != int(profile["materialCount"]):
                raise RuntimeError(
                    "The source PMX contains %d material slots; the selected profile expects %d."
                    % (len(source_pmx_model.materials), int(profile["materialCount"]))
                )
            expected_pmx_faces = sum(int(material.vertex_count) // 3 for material in source_pmx_model.materials)
            if any(int(material.vertex_count) % 3 for material in source_pmx_model.materials):
                raise RuntimeError("The source PMX has a material vertex_count that is not divisible by three.")
            if expected_pmx_faces != len(source_pmx_model.faces):
                raise RuntimeError(
                    "The source PMX material face ranges account for %d polygons, but the PMX face table contains %d."
                    % (expected_pmx_faces, len(source_pmx_model.faces))
                )
            target_armature, target_bones_by_index, created_target_rig = _mmd_converter_get_or_create_target_rig(context)

            before_import = {obj.as_pointer() for obj in bpy.data.objects}
            # This uses the upstream MMD Tools operator API. Disable physics,
            # display frames and morphs: the .inichar contract stores only the
            # weighted mesh and the target Ninja skeleton.
            # MMD Tools resolves relative PMX texture paths against os.getcwd()
            # (Path(texture).resolve()), not against the PMX directory. Import
            # under the model folder and restore Blender's previous cwd even if
            # the add-on raises during import.
            previous_working_directory = os.getcwd()
            try:
                os.chdir(str(Path(self.filepath).resolve().parent))
                result = bpy.ops.mmd_tools.import_model(
                    "EXEC_DEFAULT",
                    filepath=str(Path(self.filepath).resolve()),
                    types={"MESH", "ARMATURE"},
                    scale=float(self.import_scale),
                    # Preserve the original PMX face stream: material.vertex_count
                    # ranges are applied explicitly below, and the source model
                    # already passes its PMX topology validation.
                    clean_model=False,
                    remove_doubles=False,
                    import_adduv2_as_vertex_colors=False,
                    fix_bone_order=True,
                    fix_ik_links=False,
                    apply_bone_fixed_axis=False,
                    rename_bones=False,
                    use_underscore=False,
                    use_mipmap=True,
                    sph_blend_factor=0.0,
                    spa_blend_factor=0.0,
                )
            finally:
                os.chdir(previous_working_directory)
            if "FINISHED" not in result:
                raise RuntimeError("MMD Tools did not finish importing the selected PMX file.")
            imported_objects = [obj for obj in bpy.data.objects if obj.as_pointer() not in before_import]
            imported_armatures = [obj for obj in imported_objects if obj.type == "ARMATURE"]
            imported_meshes = [obj for obj in imported_objects if obj.type == "MESH"]
            if len(imported_armatures) != 1 or not imported_meshes:
                raise RuntimeError("Expected one imported MMD armature and at least one PMX mesh; found %d armatures and %d meshes." % (len(imported_armatures), len(imported_meshes)))
            source_armature = imported_armatures[0]
            # Keep names, not RNA wrappers, for objects that must be cleaned up
            # after mesh joining/armature removal invalidates imported wrappers.
            source_armature_name = source_armature.name
            imported_empty_names = [obj.name for obj in imported_objects if obj.type == "EMPTY"]
            if len(source_armature.data.bones) != int(profile["boneCount"]):
                raise RuntimeError("The selected PMX has %d bones; the Mayano-chibi profile expects %d. Choose the matching model file." % (len(source_armature.data.bones), int(profile["boneCount"])))

            # Verify that every imported mesh is bound to the imported PMX rig.
            bound_meshes = []
            for obj in imported_meshes:
                source_modifiers = [modifier for modifier in obj.modifiers if modifier.type == "ARMATURE" and modifier.object == source_armature]
                if source_modifiers:
                    bound_meshes.append(obj)
            if len(bound_meshes) != len(imported_meshes):
                raise RuntimeError("At least one imported PMX mesh is not bound to the PMX armature; refusing to export a partially weighted model.")
            if len(bound_meshes) != 1:
                raise RuntimeError("MMD Tools imported %d bound PMX mesh objects; the supported Mayano profile expects one mesh with the source PMX face order intact." % len(bound_meshes))
            if len(bound_meshes[0].data.polygons) != expected_pmx_faces:
                raise RuntimeError("MMD Tools imported %d polygons but the source PMX material ranges contain %d. Material restoration cannot be performed safely." % (len(bound_meshes[0].data.polygons), expected_pmx_faces))

            # Validate and explicitly repair every PMX diffuse image before any
            # join or atlas operation. Mayano-chibi has 10 PMX materials and 8
            # distinct diffuse images; a one-material result is never accepted.
            diffuse_import_stats = _mmd_converter_repair_diffuse_textures(
                bound_meshes, self.filepath,
                expected_material_count=int(profile["materialCount"]),
                expected_texture_count=int(profile.get("diffuseTextureCount", 0)) or None,
            )
            canonical_materials = _mmd_converter_collect_materials(bound_meshes)
            if len(canonical_materials) != int(profile["materialCount"]):
                raise RuntimeError("The imported source material table is incomplete; expected %d PMX materials, found %d." % (int(profile["materialCount"]), len(canonical_materials)))
            pmx_material_stats = _mmd_converter_restore_pmx_material_face_ranges(
                bound_meshes, source_pmx_model.materials, canonical_materials
            )

            # MMD Tools applies an xzy reflection to coordinates and normals but
            # retains source triangle order. Reverse winding once to restore
            # front faces for the PMX's enabled backface-culling materials.
            reversed_face_count = 0
            for obj in bound_meshes:
                reversed_face_count += _mmd_converter_reverse_face_winding(obj)

            # Keep source-to-target landmark fitting in the source PMX's
            # left/right convention. The user's in-game result shows that the
            # output still needs a separate half-turn relative to the retail
            # player. Apply that correction only after the mesh is in target
            # armature space, where it cannot be cancelled by MMD import object
            # transforms. Weight remapping is paired with that final rotation.
            source_yaw_degrees = float(profile.get("sourceToNinjaYawDegrees", 0.0))
            # Mayano-chibi was observed facing 180 degrees away from the retail
            # player in-game. Do not let a stale/older JSON profile silently
            # disable the correction: pin the verified user-requested correction
            # in code for this supported profile, while recording the profile's
            # configured value separately in the conversion report.
            profile_configured_game_facing_correction_degrees = float(
                profile.get("gameFacingCorrectionDegrees", 0.0)
            )
            if profile_key == "Mayano-chibi":
                game_facing_correction_degrees = 180.0
            else:
                game_facing_correction_degrees = profile_configured_game_facing_correction_degrees
            if abs(abs(game_facing_correction_degrees) % 360.0 - 180.0) < 1e-4:
                target_side_swap, target_side_pairs = _mmd_converter_build_target_side_swap(target_bones_by_index)
            elif abs(game_facing_correction_degrees % 360.0) < 1e-4:
                target_side_swap, target_side_pairs = {}, []
            else:
                raise RuntimeError("The MMD profile's gameFacingCorrectionDegrees must be 0 or 180 until a verified facing map is available.")
            if abs(source_yaw_degrees % 360.0) > 1e-4:
                raise RuntimeError("Mayano sourceToNinjaYawDegrees must remain 0; use gameFacingCorrectionDegrees for the post-fit game-facing adjustment.")

            fit_matrix, fit_scale, fit_residual, landmark_count = _mmd_converter_fit_transform(
                source_armature, target_armature, profile, self.fit_scale_adjustment,
                source_yaw_degrees=source_yaw_degrees, target_side_swap={},
            )
            transfer_stats = {
                "verticesRemapped": 0,
                "verticesReducedToThree": 0,
                "maxDroppedWeightFraction": 0.0,
                "metadataGroupsIgnored": 0,
                "metadataAssignmentsIgnored": 0,
            }
            for obj in bound_meshes:
                stats = _mmd_converter_remap_weights(obj, source_armature, target_armature, map_by_name, map_by_index, target_bones_by_index, target_side_swap)
                transfer_stats["verticesRemapped"] += stats["verticesRemapped"]
                transfer_stats["verticesReducedToThree"] += stats["verticesReducedToThree"]
                transfer_stats["metadataGroupsIgnored"] += stats["metadataGroupsIgnored"]
                transfer_stats["metadataAssignmentsIgnored"] += stats["metadataAssignmentsIgnored"]
                transfer_stats["maxDroppedWeightFraction"] = max(transfer_stats["maxDroppedWeightFraction"], stats["maxDroppedWeightFraction"])
                old_world = obj.matrix_world.copy()
                obj.parent = None
                obj.matrix_world = Matrix.Identity(4)
                relative = target_armature.matrix_world.inverted() @ fit_matrix @ old_world
                obj.data.transform(relative)
                facing_stats = _mmd_converter_apply_target_facing_correction(
                    obj, target_bones_by_index, game_facing_correction_degrees
                )
                if profile_key == "Mayano-chibi" and abs(abs(float(facing_stats.get("degrees", 0.0))) - 180.0) > 1e-4:
                    raise RuntimeError(
                        "Mayano-chibi facing correction was not applied: expected 180 degrees, got %s. "
                        "Loaded add-on: %s"
                        % (facing_stats.get("degrees"), Path(__file__).resolve())
                    )
                obj["ininja_mmd_game_facing_correction_degrees"] = float(game_facing_correction_degrees)
                obj.matrix_world = target_armature.matrix_world.copy()
                for modifier in list(obj.modifiers):
                    obj.modifiers.remove(modifier)
                armature_modifier = obj.modifiers.new(name="I-Ninja Target Skin", type="ARMATURE")
                armature_modifier.object = target_armature
                armature_modifier.use_deform_preserve_volume = False
                obj.hide_set(False)
                obj.hide_viewport = False
                obj.hide_render = False

            # Join any material-split objects into one target-rig mesh so each
            # atlas page corresponds to exactly one native render part.
            bpy.ops.object.select_all(action="DESELECT")
            for obj in bound_meshes:
                obj.select_set(True)
            context.view_layer.objects.active = bound_meshes[0]
            if len(bound_meshes) > 1:
                join_result = bpy.ops.object.join()
                if "FINISHED" not in join_result:
                    raise RuntimeError("Could not combine the imported MMD mesh objects into one skinned character mesh.")
            character_mesh = context.view_layer.objects.active
            if character_mesh is None or character_mesh.type != "MESH":
                raise RuntimeError("The combined MMD character mesh is missing after material consolidation.")

            material_order_stats = _mmd_converter_restore_material_order(character_mesh, canonical_materials)
            pmx_material_stats = _mmd_converter_restore_pmx_material_face_ranges(
                [character_mesh], source_pmx_model.materials, canonical_materials
            )
            atlas_stats = _mmd_converter_bake_atlases(character_mesh, atlas_size=ININJA_TEXTURE_MAX_DIMENSION)
            if int(atlas_stats.get("sourceMaterialCount", 0)) != int(profile["materialCount"]):
                raise RuntimeError("Atlas baking saw %d source materials, expected all %d PMX material slots." % (int(atlas_stats.get("sourceMaterialCount", 0)), int(profile["materialCount"])))
            if int(atlas_stats.get("atlasCount", 0)) != 3:
                raise RuntimeError("Mayano-chibi should produce three 1024x1024 sidedness-uniform diffuse atlases; got %d. Refusing to export a white or collapsed material set." % int(atlas_stats.get("atlasCount", 0)))
            mesh_modifiers = [modifier for modifier in character_mesh.modifiers if modifier.type == "ARMATURE" and modifier.object == target_armature]
            if len(mesh_modifiers) != 1 or len(character_mesh.modifiers) != 1:
                raise RuntimeError("The converted character must have exactly one Armature modifier targeting the retail Ninja rig.")
            if len(character_mesh.data.materials) > 4:
                raise RuntimeError("The converted character has %d atlas materials; the game supports at most four skinned render parts." % len(character_mesh.data.materials))

            # The PMX source armature and helper empties are no longer required;
            # all weights and rest geometry have been transferred to the target.
            # Do not iterate imported_objects here: join() may already have
            # deleted source mesh objects, and removing the armature below also
            # invalidates its old RNA wrapper. Resolve every remaining cleanup
            # target afresh by name so Blender 4.5 never sees a removed StructRNA.
            for helper_name in imported_empty_names:
                _mmd_converter_remove_named_object(helper_name, "EMPTY")
            _mmd_converter_remove_named_object(source_armature_name, "ARMATURE")

            # MMD Tools creates its own collection hierarchy. Move the kept
            # character and target rig to the scene root before removing those
            # importer-owned collections, so the finished result is a clean
            # ordinary Blender scene object pair.
            for keep_object in (character_mesh, target_armature):
                if context.scene.collection not in keep_object.users_collection:
                    context.scene.collection.objects.link(keep_object)
            for collection in list(bpy.data.collections):
                if collection.as_pointer() not in before_collections:
                    bpy.data.collections.remove(collection, do_unlink=True)

            character_mesh.name = "Mayano Chibi - I-Ninja Retarget"
            character_mesh.data.name = "Mayano Chibi - I-Ninja Mesh"
            character_mesh["ininja_mmd_profile"] = profile_key
            character_mesh["ininja_mmd_fit_scale"] = float(fit_scale)
            character_mesh["ininja_mmd_fit_residual"] = float(fit_residual)
            character_mesh["ininja_mmd_atlas_count"] = int(atlas_stats["atlasCount"])
            atlas_binding_stats = _mmd_converter_validate_atlas_material_bindings(
                character_mesh, int(atlas_stats["atlasCount"]), require_all_pages=True
            )
            character_mesh["ininja_mmd_source_yaw_degrees"] = float(source_yaw_degrees)
            character_mesh["ininja_mmd_game_facing_correction_degrees"] = float(game_facing_correction_degrees)
            character_mesh["ininja_mmd_face_winding_reversed"] = True

            # Ensure only the converted mesh is selected for the existing exporter.
            bpy.ops.object.select_all(action="DESELECT")
            character_mesh.select_set(True)
            context.view_layer.objects.active = character_mesh
            # Flush the material-table and per-polygon atlas-page edits before the
            # native exporter asks Blender for evaluated geometry.
            context.view_layer.update()
            output_path = self.output_path.strip() or str(Path(self.filepath).with_suffix(".inichar"))
            output_path = os.path.abspath(bpy.path.abspath(output_path))
            if Path(output_path).suffix.lower() != ".inichar":
                raise RuntimeError("The output filename must end in .inichar.")
            Path(output_path).parent.mkdir(parents=True, exist_ok=True)
            # Export to a sibling temporary bundle. An existing valid character
            # is not replaced until the serialized manifest passes readback.
            output_file = Path(output_path)
            temporary_output_path = str(output_file.with_name(output_file.stem + ".pending" + output_file.suffix))
            if Path(temporary_output_path).exists():
                Path(temporary_output_path).unlink()
            export_result = bpy.ops.export_scene.ininja_character(
                "EXEC_DEFAULT", filepath=temporary_output_path, selected_only=True, limit_influences=True
            )
            if "FINISHED" not in export_result or not Path(temporary_output_path).is_file():
                raise RuntimeError("The existing I-Ninja .inichar exporter did not produce an output file.")

            # Read the real serialized bundle back before reporting success.
            with zipfile.ZipFile(temporary_output_path, "r") as archive:
                manifest = json.loads(archive.read("manifest.json").decode("utf-8"))
            part_count = int(manifest.get("stats", {}).get("meshPartCount", 0))
            if part_count < 1 or part_count > 4:
                raise RuntimeError("The serialized .inichar contains %d render parts; expected 1–4." % part_count)
            serialized_materials = manifest.get("materials", [])
            if len(serialized_materials) != int(atlas_stats["atlasCount"]):
                raise RuntimeError(
                    "The serialized .inichar contains %d materials, but the conversion generated %d PMX diffuse atlases. "
                    "Exporter source-slot diagnostics: %s. Refusing a texture-collapsed character."
                    % (
                        len(serialized_materials), int(atlas_stats["atlasCount"]),
                        json.dumps({
                            "atlasMaterialBindings": atlas_binding_stats,
                            "materialRecords": [
                                {"name": item.get("name"), "texture": item.get("texture")}
                                for item in serialized_materials
                            ],
                        }, ensure_ascii=False),
                    )
                )
            if len(serialized_materials) > 4:
                raise RuntimeError("The serialized .inichar contains more than four materials.")
            serialized_textures = {str(material.get("texture")) for material in serialized_materials if material.get("texture")}
            if len(serialized_textures) != int(atlas_stats["atlasCount"]):
                raise RuntimeError("The serialized .inichar contains %d unique textures for %d expected atlas pages." % (len(serialized_textures), int(atlas_stats["atlasCount"])))
            if any(str(material.get("alphaMode", "OPAQUE")).upper() != "OPAQUE" for material in manifest.get("materials", [])):
                raise RuntimeError("The serialized .inichar contains a non-OPAQUE material mode that the current game writer does not support.")
            if manifest.get("rig", {}).get("templateId") != ININJA_NINJA_RIG_TEMPLATE_ID or manifest.get("rig", {}).get("templateHash") != ININJA_NINJA_RIG_TEMPLATE_HASH:
                raise RuntimeError("The serialized .inichar does not contain the exact retail Ninja 46-bone template.")
            if int(manifest.get("rig", {}).get("boneCount", 0)) != 46 or int(manifest.get("rig", {}).get("skinInfluenceLimit", 0)) != 3:
                raise RuntimeError("The serialized .inichar has an incompatible rig or skin influence limit.")

            os.replace(temporary_output_path, output_path)
            temporary_output_path = None
            report = {
                "format": "ininja-mmd-conversion-report", "version": 1,
                "sourcePmx": str(Path(self.filepath).name), "profile": profile_key,
                "converterVersion": ".".join(str(value) for value in bl_info["version"]),
                "converterModulePath": str(Path(__file__).resolve()),
                "profileMapPath": str(Path(__file__).resolve().parent / "templates" / "Mayano-MMD-Bone-Map.json"),
                "profileConfiguredGameFacingCorrectionDegrees": float(profile_configured_game_facing_correction_degrees),
                "blenderVersion": str(bpy.app.version_string), "mmdToolsOperator": "bpy.ops.mmd_tools.import_model",
                "mmdToolsModule": mmd_tools_module,
                "mmdImportScale": float(self.import_scale), "automaticFitScale": float(fit_scale),
                "fitScaleAdjustment": float(self.fit_scale_adjustment), "fitResidual": float(fit_residual),
                "fitLandmarks": int(landmark_count), "sourceYawCorrectionDegrees": float(source_yaw_degrees),
                "gameFacingCorrectionDegrees": float(game_facing_correction_degrees),
                "gameFacingPivot": facing_stats,
                "targetLeftRightBonePairsSwapped": [list(pair) for pair in target_side_pairs],
                "faceWindingReversed": True, "reversedFaceCount": int(reversed_face_count),
                "gameUvVFlipApplied": True, "gameUvUFlipped": False,
                "diffuseImport": diffuse_import_stats, "materialOrder": material_order_stats,
                "pmxMaterialFaceRanges": pmx_material_stats,
                "weightTransfer": transfer_stats, "atlas": atlas_stats, "atlasMaterialBindings": atlas_binding_stats,
                "serializedMeshParts": part_count,
                "serializedVertices": int(manifest.get("stats", {}).get("vertexCount", 0)),
                "serializedTriangles": int(manifest.get("stats", {}).get("triangleCount", 0)),
                "warnings": [
                    "MMD morphs, rigid-body physics, spring bones, toon/sphere maps and MMD-only control bones are not represented in .inichar.",
                    "The native custom-player writer accepts OPAQUE materials only. Mayano eyebrow alpha is composited over the face-skin reference and the cheek white-background map is baked with multiplicative skin blending; no runtime alpha or blend mode is required for those materials.",
                    "This is a retargeted first-pass character. Verify head, hair, elbows, knees, hands and texture layout in Blender and in-game before treating it as final.",
                ] + (["Other source textures still contain alpha not covered by the Mayano face-detail bake: " + ", ".join(atlas_stats["unhandledAlphaSources"])] if atlas_stats["unhandledAlphaSources"] else []),
                "outputInichar": output_path,
            }
            report_path = str(Path(output_path).with_suffix(".conversion-report.json"))
            try:
                Path(report_path).write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
            except Exception as report_error:
                self.report({"WARNING"}, "The .inichar was exported, but the optional conversion report could not be written: %s" % report_error)

            self.report({"INFO"}, "Converted Mayano-chibi: scale %.3f, %d atlas parts, %d verts; wrote %s" % (
                fit_scale, part_count, int(manifest.get("stats", {}).get("vertexCount", 0)), Path(output_path).name
            ))
            return {"FINISHED"}
        except Exception as exc:
            # Roll back all objects/data created by this conversion attempt.
            # This includes an automatically imported target .inirit rig, MMD
            # source objects and newly generated atlases; pre-existing scene
            # objects and an existing final .inichar are left untouched.
            try:
                for obj in list(bpy.data.objects):
                    if obj.as_pointer() not in before_objects:
                        bpy.data.objects.remove(obj, do_unlink=True)
                for collection in list(bpy.data.collections):
                    if collection.as_pointer() not in before_collections:
                        bpy.data.collections.remove(collection, do_unlink=True)
                for collection, previous in (
                    (bpy.data.meshes, before_meshes),
                    (bpy.data.armatures, before_armatures),
                    (bpy.data.materials, before_materials),
                    (bpy.data.images, before_images),
                ):
                    for datablock in list(collection):
                        if datablock.as_pointer() not in previous and int(getattr(datablock, "users", 0)) == 0:
                            collection.remove(datablock)
            except Exception:
                pass
            if temporary_output_path:
                try:
                    Path(temporary_output_path).unlink(missing_ok=True)
                except Exception:
                    pass
            self.report({"ERROR"}, "Could not convert MMD character to I-Ninja: %s" % exc)
            return {"CANCELLED"}

def menu_func_export(self, context):
    self.layout.operator(EXPORT_SCENE_OT_ininja_model.bl_idname, text="I-Ninja Model (.inimodel)")
    self.layout.operator(EXPORT_SCENE_OT_ininja_character.bl_idname, text="I-Ninja Rigged Character (.inichar)")
    self.layout.operator(EXPORT_SCENE_OT_ininja_level.bl_idname, text="I-Ninja Level Model (.inilevel)")


def menu_func_import(self, context):
    self.layout.operator(IMPORT_SCENE_OT_ininja_rig_template.bl_idname, text="I-Ninja Player Rig Template (.inirit)")
    self.layout.operator(IMPORT_SCENE_OT_ininja_mmd_character.bl_idname, text="MMD Character to I-Ninja (.pmx → .inichar)")


classes = (
    EXPORT_SCENE_OT_ininja_model,
    EXPORT_SCENE_OT_ininja_character,
    IMPORT_SCENE_OT_ininja_rig_template,
    IMPORT_SCENE_OT_ininja_mmd_character,
    EXPORT_SCENE_OT_ininja_level,
    MESH_OT_ininja_set_collision_face_tag,
    VIEW3D_PT_ininja_level_export,
)


def register():
    _register_level_export_properties()
    for cls in classes:
        bpy.utils.register_class(cls)
    bpy.types.TOPBAR_MT_file_export.append(menu_func_export)
    bpy.types.TOPBAR_MT_file_import.append(menu_func_import)


def unregister():
    bpy.types.TOPBAR_MT_file_export.remove(menu_func_export)
    bpy.types.TOPBAR_MT_file_import.remove(menu_func_import)
    for cls in reversed(classes):
        bpy.utils.unregister_class(cls)
    _unregister_level_export_properties()


if __name__ == "__main__":
    register()
