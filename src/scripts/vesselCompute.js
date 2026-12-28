/**
 * vesselCompute.js
 * Builds the ThrowForm shapes in the visitor's browser.
 *
 * The geometry comes from vesselGeometry.js, a JavaScript version of the
 * Vessel_hops.gh Grasshopper definition. This file turns it into rhino3dm
 * documents, so the 3D view and the .3dm download work the same way as they
 * did with Rhino Compute:
 *   - vesselDoc        → the main vessel geometry ("Geometry" output)
 *   - ribToolDoc       → the rib/shaping tool ("Rib Tool" output)
 *   - profileCurveDoc  → the profile silhouette ("Profile Curve" output)
 */

import rhino3dm from 'https://cdn.jsdelivr.net/npm/rhino3dm@8.0.0-beta2/rhino3dm.module.js'
import { buildVessel } from './vesselGeometry.js'

let rhino // rhino3dm WASM module (loaded once)

/**
 * Initialize the rhino3dm WASM module. Call once before computing.
 */
async function initRhino() {
  if (!rhino) {
    rhino = await rhino3dm()
    console.log('Loaded rhino3dm (local).')
  }
}

/**
 * Put a plain mesh into a new File3dm document. No mesh gives an empty document.
 */
function toDoc(shape) {
  const doc = new rhino.File3dm()
  doc.settings().modelUnitSystem = rhino.UnitSystem.Inches
  if (!shape) return doc

  const mesh = new rhino.Mesh()
  const vertices = mesh.vertices()
  const normals = mesh.normals()
  const uvs = mesh.textureCoordinates()
  const faces = mesh.faces()
  for (const [x, y, z] of shape.positions) vertices.add(x, y, z)
  for (const [x, y, z] of shape.normals) normals.add(x, y, z)
  for (const [u, v] of shape.uvs) uvs.add(u, v)
  const same = (i, j) => shape.positions[i].every((v, k) => Math.abs(v - shape.positions[j][k]) < 1e-9)
  for (const [a, b, c, d] of shape.quads) {
    // At the middle of the floor two corners meet, so the face is a triangle
    if (same(a, b)) faces.addTriFace(a, c, d)
    else if (same(b, c)) faces.addTriFace(a, b, d)
    else if (same(c, d) || same(d, a)) faces.addTriFace(a, b, c)
    else faces.addQuadFace(a, b, c, d)
  }
  doc.objects().add(mesh, null)
  return doc
}

/**
 * Build the vessel, rib tool and profile curve.
 *
 * @param {Object} data - Key/value pairs using the Grasshopper input names
 * @returns {{ vesselDoc: File3dm, ribToolDoc: File3dm, profileCurveDoc: File3dm, metadata: Object[] }}
 */
function computeVessel(data) {
  const shape = buildVessel({
    points: (data['Points'] || []).map((p) => JSON.parse(p)),
    thickness: data['Pot Thickness'],
    interpolate: data['Curve Style'],
    ribWidth: data['Rib Width'],
    ridges: data['Ridges'],
    ridgeDepth: data['Ridge Depth'],
    wild: data['Wild?'],
  })

  // Volumes in cubic inches
  const metadata = []
  if (shape.vesselVolume != null) metadata.push({ name: 'Material Volume', value: shape.vesselVolume })
  if (shape.ribVolume != null) metadata.push({ name: 'Rib Tool Volume', value: shape.ribVolume })

  return {
    vesselDoc: toDoc(shape.vessel),
    ribToolDoc: toDoc(shape.ribTool),
    profileCurveDoc: toDoc(shape.profileCurve),
    metadata,
  }
}

/**
 * Download a File3dm document as a .3dm file.
 */
function download3dm(doc, fileName) {
  const options = new rhino.File3dmWriteOptions()
  options.version = 7
  const buffer = doc.toByteArrayOptions(options)
  const blob = new Blob([buffer], { type: 'application/octet-stream' })
  const link = document.createElement('a')
  link.href = window.URL.createObjectURL(blob)
  link.download = fileName + '.3dm'
  link.click()
}

export { initRhino, computeVessel, download3dm }
