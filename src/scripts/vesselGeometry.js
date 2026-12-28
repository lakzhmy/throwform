/**
 * vesselGeometry.js
 * The Vessel_hops.gh Grasshopper definition, rewritten in plain JavaScript.
 *
 * No Rhino, no server and no imports, so it runs in any browser (or in Node).
 * Units are inches. Z is up. The profile is a list of [radius, z] pairs.
 *
 * Each function returns simple meshes:
 *   { positions: [[x,y,z]…], normals: [[x,y,z]…], uvs: [[u,v]…], quads: [[a,b,c,d]…] }
 */

// Constants that are fixed inside the Grasshopper definition
const RING_RADIUS = 7        // "MainWidth" slider
const RIB_THICKNESS = 0.2    // Unit Z factor in the Rib Tool group
const PIPE_RADIUS = 0.1      // Pipe radius for the profile curve
const WILD_LIFT = 2          // the ridged vessel is moved up by 2

const PROFILE_SAMPLES = 100
const ANGLE_STEPS = 96
const SPECKLE_SCALE = 70    // inches of wall per texture unit
const EPS = 1e-9

// ─── Small 2D/3D helpers ────────────────────────────────────────────────────

const dist2 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1])
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
]
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
function unit(v) {
  const l = Math.hypot(...v)
  return l < EPS ? v.map(() => 0) : v.map((c) => c / l)
}

// ─── Profile curve ──────────────────────────────────────────────────────────

/** "Nurbs" style: clamped, uniform B-spline using the points as control points. */
function nurbsEvaluator(points) {
  const degree = Math.min(3, points.length - 1)
  const spans = points.length - degree
  const knot = (i) => Math.min(Math.max(i - degree, 0), spans)
  return (s) => {
    const t = s * spans
    const k = Math.min(Math.floor(t), spans - 1) + degree
    const d = []
    for (let j = 0; j <= degree; j++) d.push(points[j + k - degree])
    for (let r = 1; r <= degree; r++) {
      for (let j = degree; j >= r; j--) {
        const lo = knot(j + k - degree)
        const hi = knot(j + 1 + k - r)
        const a = (t - lo) / (hi - lo)
        d[j] = [(1 - a) * d[j - 1][0] + a * d[j][0], (1 - a) * d[j - 1][1] + a * d[j][1]]
      }
    }
    return d[degree]
  }
}

/** Solve A·x = b for several right-hand sides (small dense systems only). */
function solve(A, b) {
  const n = A.length
  const M = A.map((row, i) => [...row, ...b[i]])
  for (let i = 0; i < n; i++) {
    let p = i
    for (let k = i + 1; k < n; k++) if (Math.abs(M[k][i]) > Math.abs(M[p][i])) p = k
    ;[M[i], M[p]] = [M[p], M[i]]
    for (let k = 0; k < n; k++) {
      if (k === i) continue
      const f = M[k][i] / M[i][i]
      if (f) for (let c = i; c < M[k].length; c++) M[k][c] -= f * M[i][c]
    }
  }
  return M.map((row, i) => row.slice(n).map((v) => v / row[i]))
}

/** Evaluate a cubic Hermite spline at parameter t. */
function hermiteEvaluator(params, points, tangents) {
  const total = params[params.length - 1]
  return (s) => {
    const t = s * total
    let i = 0
    while (i < params.length - 2 && t > params[i + 1]) i++
    const h = params[i + 1] - params[i]
    const u = (t - params[i]) / h
    const a = (1 + 2 * u) * (1 - u) ** 2
    const b = h * u * (1 - u) ** 2
    const c = u * u * (3 - 2 * u)
    const d = h * u * u * (u - 1)
    return [0, 1].map(
      (k) => a * points[i][k] + b * tangents[i][k] + c * points[i + 1][k] + d * tangents[i + 1][k]
    )
  }
}

function chordData(points) {
  const params = [0]
  for (let i = 1; i < points.length; i++) params.push(params[i - 1] + dist2(points[i], points[i - 1]))
  const h = params.slice(1).map((p, i) => p - params[i])
  const slope = h.map((len, i) => [0, 1].map((k) => (points[i + 1][k] - points[i][k]) / len))
  return { params, h, slope }
}

/**
 * "Interpolate" style: cubic spline through the points with chord spacing.
 * Rhino's end tangent is the direction of the parabola through the first
 * (or last) three points, scaled to length 1.
 */
function interpolateEvaluator(points) {
  const n = points.length
  const { params, h, slope } = chordData(points)
  if (n === 2) return hermiteEvaluator(params, points, [slope[0], slope[0]])

  const endTangent = (h0, h1, d0, d1) =>
    unit([0, 1].map((k) => (2 * h0 + h1) * d0[k] - h0 * d1[k]))

  const A = points.map(() => new Array(n).fill(0))
  const b = points.map(() => [0, 0])
  A[0][0] = 1
  b[0] = endTangent(h[0], h[1], slope[0], slope[1])
  A[n - 1][n - 1] = 1
  b[n - 1] = endTangent(h[n - 2], h[n - 3], slope[n - 2], slope[n - 3])
  for (let i = 1; i < n - 1; i++) {
    A[i][i - 1] = h[i]
    A[i][i] = 2 * (h[i - 1] + h[i])
    A[i][i + 1] = h[i - 1]
    b[i] = [0, 1].map((k) => 3 * (h[i] * slope[i - 1][k] + h[i - 1] * slope[i][k]))
  }
  return hermiteEvaluator(params, points, solve(A, b))
}

/** Remove points that sit on top of the previous one (they break the spline). */
function dropRepeats(points) {
  return points.filter((p, i) => i === 0 || dist2(p, points[i - 1]) > 1e-6)
}

/** Returns a function s ∈ [0,1] → [radius, z], or null if there are too few points. */
export function profileEvaluator(points, interpolate) {
  const clean = interpolate ? dropRepeats(points) : points
  if (clean.length < 2) return null
  if (dist2(clean[0], clean[1]) < 1e-6 && clean.length === 2) return null
  return interpolate ? interpolateEvaluator(clean) : nurbsEvaluator(clean)
}

export function sampleProfile(points, interpolate, count = PROFILE_SAMPLES) {
  const at = profileEvaluator(points, interpolate)
  if (!at) return []
  const out = []
  for (let i = 0; i <= count; i++) out.push(at(i / count))
  return dropRepeats(out)
}

// ─── Offset (wall thickness) ────────────────────────────────────────────────

/** Unit normals of a polyline, on its right-hand side (outward for a pot wall). */
function polylineNormals(line) {
  return line.map((_, i) => {
    const a = line[Math.max(i - 1, 0)]
    const b = line[Math.min(i + 1, line.length - 1)]
    const t = unit([b[0] - a[0], b[1] - a[1]])
    return [t[1], -t[0]]
  })
}

function segmentHit(a, b, c, d) {
  const r = [b[0] - a[0], b[1] - a[1]]
  const s = [d[0] - c[0], d[1] - c[1]]
  const det = r[0] * s[1] - r[1] * s[0]
  if (Math.abs(det) < 1e-14) return null
  const q = [c[0] - a[0], c[1] - a[1]]
  const t = (q[0] * s[1] - q[1] * s[0]) / det
  const u = (q[0] * r[1] - q[1] * r[0]) / det
  return t >= 0 && t <= 1 && u >= 0 && u <= 1 ? [a[0] + t * r[0], a[1] + t * r[1]] : null
}

function distanceToLine(p, line) {
  let best = Infinity
  for (let i = 0; i < line.length - 1; i++) {
    const a = line[i]
    const d = [line[i + 1][0] - a[0], line[i + 1][1] - a[1]]
    const l2 = d[0] * d[0] + d[1] * d[1]
    const t = l2 ? Math.min(1, Math.max(0, ((p[0] - a[0]) * d[0] + (p[1] - a[1]) * d[1]) / l2)) : 0
    best = Math.min(best, Math.hypot(p[0] - a[0] - t * d[0], p[1] - a[1] - t * d[1]))
  }
  return best
}

/** Cut out the loops an offset makes where the wall is thicker than a tight inward curve. */
function trimLoops(line, source, distance) {
  const out = [line[0]]
  let i = 0
  let start = line[0]
  while (i < line.length - 1) {
    let jump = null
    for (let j = line.length - 2; j > i + 1; j--) {
      const hit = segmentHit(start, line[i + 1], line[j], line[j + 1])
      if (!hit) continue
      // Only cut a loop whose inside is closer to the wall than the thickness
      let nearest = Infinity
      for (let k = i + 1; k <= j; k++) nearest = Math.min(nearest, distanceToLine(line[k], source))
      if (nearest < distance * 0.999) {
        jump = { j, hit }
        break
      }
    }
    if (jump) {
      out.push(jump.hit)
      start = jump.hit
      i = jump.j
    } else {
      out.push(line[i + 1])
      start = line[i + 1]
      i++
    }
  }
  return dropRepeats(out)
}

/**
 * Offset the inside of the pot (flat floor + profile) outward by the thickness.
 * Returns the outer wall, starting at the sharp bottom corner.
 */
export function offsetWall(profile, thickness) {
  const normals = polylineNormals(profile)
  const wall = profile.map((p, i) => [p[0] + normals[i][0] * thickness, p[1] + normals[i][1] * thickness])
  const floorZ = profile[0][1] - thickness

  // Extend the wall in a straight line down to the offset floor (sharp corner)
  const dir = unit([profile[1][0] - profile[0][0], profile[1][1] - profile[0][1]])
  if (profile[0][0] < 1e-6) {
    wall.unshift([0, floorZ])
  } else if (dir[1] > 1e-3) {
    const s = (wall[0][1] - floorZ) / dir[1]
    wall.unshift([wall[0][0] - dir[0] * s, floorZ])
  } else {
    wall.unshift([profile[0][0], floorZ])
  }
  return trimLoops(dropRepeats(wall), [[0, profile[0][1]], ...profile], thickness)
}

// ─── Mesh building ──────────────────────────────────────────────────────────

const emptyMesh = () => ({ positions: [], normals: [], uvs: [], quads: [] })

function append(target, source) {
  const base = target.positions.length
  target.positions.push(...source.positions)
  target.normals.push(...source.normals)
  target.uvs.push(...source.uvs)
  for (const q of source.quads) target.quads.push(q.map((i) => i + base))
}

/** Turn a grid of points [row][column] into a smooth mesh. */
function gridMesh(rows, { flip = false, closed = false } = {}) {
  const mesh = emptyMesh()
  const nr = rows.length
  const nc = rows[0].length
  // Texture coordinates sized so the speckles look round and even on the pot
  let v = 0
  rows.forEach((row, r) => {
    if (r > 0) v += Math.hypot(...sub(row[0], rows[r - 1][0])) / SPECKLE_SCALE
    row.forEach((p, c) => {
      mesh.positions.push(p)
      mesh.uvs.push([(c / (nc - 1)) * 0.75, v])
    })
  })
  const sums = mesh.positions.map(() => [0, 0, 0])
  for (let r = 0; r < nr - 1; r++) {
    for (let c = 0; c < nc - 1; c++) {
      const a = r * nc + c
      const quad = flip ? [a, a + nc, a + nc + 1, a + 1] : [a, a + 1, a + nc + 1, a + nc]
      mesh.quads.push(quad)
      const P = quad.map((i) => mesh.positions[i])
      const n = cross(sub(P[2], P[0]), sub(P[3], P[1]))
      for (const i of quad) for (let k = 0; k < 3; k++) sums[i][k] += n[k]
    }
  }
  if (closed) {
    // First and last column are the same place, so share their normals
    for (let r = 0; r < nr; r++) {
      const a = r * nc
      const b = a + nc - 1
      const n = [0, 1, 2].map((k) => sums[a][k] + sums[b][k])
      sums[a] = n
      sums[b] = n
    }
  }
  mesh.normals = sums.map(unit)
  return mesh
}

/** Revolve a [radius, z] line around the Z axis. */
function revolve(line, flip) {
  const rows = line.map(([r, z]) => {
    const row = []
    for (let i = 0; i <= ANGLE_STEPS; i++) {
      const a = ((i % ANGLE_STEPS) / ANGLE_STEPS) * Math.PI * 2
      row.push([r * Math.cos(a), r * Math.sin(a), z])
    }
    return row
  })
  return gridMesh(rows, { flip, closed: true })
}

/** Solid volume of one or more meshes that together form a closed shape. */
export function meshVolume(mesh) {
  let v = 0
  for (const [a, b, c, d] of mesh.quads) {
    const [A, B, C, D] = [a, b, c, d].map((i) => mesh.positions[i])
    v += dot(A, cross(B, C)) + dot(A, cross(C, D))
  }
  return Math.abs(v / 6)
}

function surfaceCentroid(mesh) {
  let total = 0
  const c = [0, 0, 0]
  const add = (A, B, C) => {
    const area = Math.hypot(...cross(sub(B, A), sub(C, A))) / 2
    total += area
    for (let k = 0; k < 3; k++) c[k] += (area * (A[k] + B[k] + C[k])) / 3
  }
  for (const [a, b, d, e] of mesh.quads) {
    const [A, B, C, D] = [a, b, d, e].map((i) => mesh.positions[i])
    add(A, B, C)
    add(A, C, D)
  }
  return total ? c.map((x) => x / total) : c
}

// ─── Simple vessel ──────────────────────────────────────────────────────────

function simpleVessel(profile, thickness) {
  const outer = offsetWall(profile, thickness)
  const top = profile[profile.length - 1]
  const topOuter = outer[outer.length - 1]
  const mesh = emptyMesh()
  // Separate pieces so the rim and the bottom edge stay crisp
  append(mesh, revolve([[0, profile[0][1]], profile[0]], true))    // inside floor
  append(mesh, revolve(profile, true))                             // inside wall
  append(mesh, revolve([top, topOuter], true))                     // rim
  append(mesh, revolve(outer, false))                              // outside wall
  append(mesh, revolve([[0, outer[0][1]], outer[0]], false))       // underside
  return mesh
}

function flatDisc([r, z], thickness) {
  const mesh = emptyMesh()
  append(mesh, revolve([[0, z], [r, z]], true))
  append(mesh, revolve([[r, z - thickness], [r, z]], false))
  append(mesh, revolve([[0, z - thickness], [r, z - thickness]], false))
  return mesh
}

// ─── Ridged ("Wild") vessel ─────────────────────────────────────────────────

/** Closed smooth curve through points that alternate between two radii. */
function ridgeRingEvaluator(ridges, depth) {
  const points = []
  for (let i = 0; i < ridges; i++) {
    const a = (i / ridges) * Math.PI * 2
    const r = RING_RADIUS * (i % 2 === 0 ? depth : 1)
    points.push([r * Math.cos(a), r * Math.sin(a)])
  }
  points.push(points[0])
  const { params, h, slope } = chordData(points)
  const n = ridges
  const A = Array.from({ length: n }, () => new Array(n).fill(0))
  const b = []
  for (let i = 0; i < n; i++) {
    const p = (i - 1 + n) % n
    A[i][p] += h[i]
    A[i][i] += 2 * (h[p] + h[i])
    A[i][(i + 1) % n] += h[p]
    b.push([0, 1].map((k) => 3 * (h[i] * slope[p][k] + h[p] * slope[i][k])))
  }
  const tangents = solve(A, b)
  tangents.push(tangents[0])
  return hermiteEvaluator(params, points, tangents)
}

/**
 * Rail Revolution scales the ring relative to one point of the profile: the
 * point where the profile and the flat ring (at z = 0) come closest together.
 */
function closestOnProfile(at, ringAt) {
  const gap = (s, u) => {
    const [r, z] = at(s)
    const [x, y] = ringAt(u)
    return Math.hypot(r - x, y, z)
  }
  // Coarse search first. The ring is symmetric, so a quarter of it is enough.
  const N = 100
  const M = 200
  let best = [0, 0]
  let bestGap = Infinity
  for (let i = 0; i <= N; i++) {
    for (let j = 0; j <= M; j++) {
      const g = gap(i / N, (j / M) * 0.25)
      if (g < bestGap - 1e-9) {
        bestGap = g
        best = [i / N, (j / M) * 0.25]
      }
    }
  }
  // Then narrow in on it
  let ds = 1 / N
  let du = 0.25 / M
  while (ds > 1e-7) {
    let moved = false
    for (const [a, b] of [[ds, 0], [-ds, 0], [0, du], [0, -du], [ds, du], [-ds, -du], [ds, -du], [-ds, du]]) {
      const s = Math.min(1, Math.max(0, best[0] + a))
      const u = Math.min(0.5, Math.max(0, best[1] + b))
      const g = gap(s, u)
      if (g < bestGap - 1e-12) {
        bestGap = g
        best = [s, u]
        moved = true
      }
    }
    if (!moved) {
      ds /= 2
      du /= 2
    }
  }
  return at(best[0])
}

function ridgedVessel(profile, at, thickness, ridges, depth) {
  const ringAt = ridgeRingEvaluator(ridges, depth)
  const steps = ridges * Math.max(4, Math.ceil((ANGLE_STEPS * 2) / ridges))
  const ring = []
  for (let i = 0; i < steps; i++) ring.push(ringAt(i / steps))
  ring.push(ring[0])

  const ref = closestOnProfile(at, ringAt)
  const refRadius = Math.max(ref[0], 1e-3)
  const wallRows = profile.map(([r, z]) =>
    ring.map(([x, y]) => [(x * r) / refRadius, (y * r) / refRadius, z - ref[1] + WILD_LIFT])
  )
  // Floor: shrink the first row towards the middle
  const floorRows = [0, 0.25, 0.5, 0.75, 0.95].map((k) =>
    wallRows[0].map(([x, y, z]) => [x * k, y * k, z])
  )
  const rows = [...floorRows, ...wallRows]

  // Offset Mesh pushes every vertex outward along its normal
  const outward = gridMesh(rows, { closed: true })
  const nc = ring.length
  const outerRows = rows.map((row, r) =>
    row.map((p, c) => {
      const n = r === 0 ? [0, 0, -1] : outward.normals[r * nc + c]
      return p.map((v, k) => v + n[k] * thickness)
    })
  )
  const mesh = emptyMesh()
  append(mesh, gridMesh(rows, { flip: true, closed: true }))
  append(mesh, gridMesh([rows[rows.length - 1], outerRows[rows.length - 1]], { flip: true, closed: true }))
  append(mesh, gridMesh(outerRows, { closed: true }))
  return mesh
}

// ─── Rib tool ───────────────────────────────────────────────────────────────

/** Flat plate: the profile, copied sideways by the rib width, 0.2 in thick, lying flat. */
function ribTool(profile, width) {
  const h = RIB_THICKNESS
  const edge = (dx, z) => profile.map(([r, y]) => [r + dx, y, z])
  const [lb, rb, lt, rt] = [edge(-width, 0), edge(0, 0), edge(-width, h), edge(0, h)]
  const last = profile.length - 1
  const mesh = emptyMesh()
  append(mesh, gridMesh([lt, rt], { flip: true }))
  append(mesh, gridMesh([lb, rb]))
  append(mesh, gridMesh([rb, rt]))
  append(mesh, gridMesh([lb, lt], { flip: true }))
  append(mesh, gridMesh([[lb[0], rb[0]], [lt[0], rt[0]]]))
  append(mesh, gridMesh([[lb[last], rb[last]], [lt[last], rt[last]]], { flip: true }))
  const c = surfaceCentroid(mesh)
  mesh.positions = mesh.positions.map((p) => sub(p, c))
  return mesh
}

// ─── Profile curve shown as a thin pipe with round ends ─────────────────────

function profilePipe(profile) {
  const R = PIPE_RADIUS
  const normals = polylineNormals(profile)
  const steps = 12
  const circle = (center, n, radius) => {
    const row = []
    for (let i = 0; i <= steps; i++) {
      const a = ((i % steps) / steps) * Math.PI * 2
      const k = Math.cos(a) * radius
      row.push([center[0] + n[0] * k, Math.sin(a) * radius, center[1] + n[1] * k])
    }
    return row
  }
  const cap = (i, sign) =>
    [0, 1, 2, 3].map((k) => {
      const a = ((k / 4) * Math.PI) / 2 // 0 at the tip, 90° at the pipe
      const n = normals[i]
      const along = [-n[1] * sign, n[0] * sign]
      const c = [0, 1].map((j) => profile[i][j] + along[j] * R * Math.cos(a))
      return circle(c, n, R * Math.sin(a))
    })
  const last = profile.length - 1
  const rows = [
    ...cap(0, -1),
    ...profile.map((p, i) => circle(p, normals[i], R)),
    ...cap(last, 1).reverse(),
  ]
  return gridMesh(rows, { closed: true })
}

// ─── Main entry ─────────────────────────────────────────────────────────────

/**
 * @param {Object} input
 * @param {{X:number, Z:number}[]} input.points - profile points, bottom to top
 * @returns {{ vessel, ribTool, profileCurve, vesselVolume, ribVolume }}
 *   One point is not a curve, so it gives a flat disc and no rib tool or profile curve.
 */
export function buildVessel({ points, thickness, interpolate, ribWidth, ridges, ridgeDepth, wild }) {
  const pts = points.map((p) => [p.X, p.Z])
  const at = profileEvaluator(pts, interpolate)
  const profile = sampleProfile(pts, interpolate)
  if (!at || profile.length < 2) {
    const vessel = pts.length && pts[0][0] > 1e-6 ? flatDisc(pts[0], thickness) : null
    return { vessel, ribTool: null, profileCurve: null, vesselVolume: vessel ? meshVolume(vessel) : 0, ribVolume: null }
  }

  const vessel = wild
    ? ridgedVessel(profile, at, thickness, ridges, ridgeDepth)
    : simpleVessel(profile, thickness)
  const rib = ribTool(profile, ribWidth)

  return {
    vessel,
    ribTool: rib,
    profileCurve: profilePipe(profile),
    vesselVolume: meshVolume(vessel),
    ribVolume: meshVolume(rib),
  }
}
