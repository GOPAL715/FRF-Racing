using System.Collections.Generic;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;

/// <summary>
/// One-click demo-scene builder (Phase 28): generates the Coast Circuit —
/// road/apron ribbons from the same Catmull-Rom control points and Hermite
/// math as game.js/server/track.js — plus start gantry, 7 checkpoint gates,
/// pickup pads, RaceManager and a chase camera into the ACTIVE scene under
/// a deletable root ("FRF Generated"). Run: menu FRF Race > Build Coast
/// Circuit Scene. Then place car prefabs (CarController) on the grid behind
/// the start line and assign CameraFollow.target. The start/finish trigger
/// needs a small forwarder to RaceManager.NotifyLapLine (see unity/README).
/// </summary>
public static class FRFSceneBuilder
{
    // Coast Circuit control points [x,z] — keep in sync with TRACK_DEFS in game.js.
    static readonly Vector2[] CoastPoints =
    {
        new Vector2(0f, 120f), new Vector2(55f, 95f), new Vector2(95f, 70f), new Vector2(110f, 15f),
        new Vector2(85f, -35f), new Vector2(95f, -85f), new Vector2(45f, -115f), new Vector2(-10f, -95f),
        new Vector2(-55f, -120f), new Vector2(-100f, -80f), new Vector2(-85f, -20f), new Vector2(-110f, 40f),
        new Vector2(-70f, 95f), new Vector2(-30f, 115f),
    };

    const float RoadHalfWidth = 10f;    // game.js ROAD_HALF (20 m road)
    const float ApronHalfWidth = 20.5f; // game.js RUNOFF_MAX + 1.5
    const int SamplesPerSegment = 24;
    const int CheckpointCount = 8;      // start gate + 7 gates (matches RaceManager default)

    [MenuItem("FRF Race/Build Coast Circuit Scene")]
    public static void Build()
    {
        var root = new GameObject("FRF Generated (Coast Circuit)");
        Undo.RegisterCreatedObjectUndo(root, "Build FRF Scene");

        var samples = SampleClosed(CoastPoints, SamplesPerSegment);

        // Ground + ribbons (road gets a MeshCollider so Rigidbody cars drive on it).
        var ground = GameObject.CreatePrimitive(PrimitiveType.Plane);
        ground.name = "Ground";
        ground.transform.SetParent(root.transform, false);
        ground.transform.localScale = new Vector3(700f, 1f, 700f);
        ground.GetComponent<Renderer>().sharedMaterial = Lit(0x5da244);

        var apron = Ribbon("Apron", samples, ApronHalfWidth, 0.012f, Lit(0x9a7b52));
        apron.transform.SetParent(root.transform, false);
        var road = Ribbon("Road", samples, RoadHalfWidth, 0.03f, Lit(0x3c414d));
        road.transform.SetParent(root.transform, false);
        var roadCollider = road.AddComponent<MeshCollider>();
        roadCollider.sharedMesh = road.GetComponent<MeshFilter>().sharedMesh;

        // RaceManager (checkpoint/lap authority for the local/offline build).
        var rmObj = new GameObject("RaceManager");
        rmObj.transform.SetParent(root.transform, false);
        var raceManager = rmObj.AddComponent<RaceManager>();
        raceManager.totalLaps = 3;
        raceManager.checkpointCount = CheckpointCount;

        BuildGantry(root.transform, samples[0]);
        BuildGates(root.transform, samples, raceManager);
        BuildPickups(root.transform, samples);

        // Light + camera if the scene has none.
        if (!Object.FindObjectOfType<Light>())
        {
            var lightObj = new GameObject("Sun");
            lightObj.transform.SetParent(root.transform, false);
            var light = lightObj.AddComponent<Light>();
            light.type = LightType.Directional;
            lightObj.transform.rotation = Quaternion.Euler(50f, -30f, 0f);
        }
        if (Camera.main == null)
        {
            var camObj = new GameObject("Main Camera");
            camObj.tag = "MainCamera";
            camObj.transform.SetParent(root.transform, false);
            camObj.AddComponent<Camera>();
            camObj.AddComponent<CameraFollow>();
            var start = samples[0];
            camObj.transform.position = start.pos + Vector3.up * 6f - start.tan * 12f;
            camObj.transform.LookAt(start.pos + start.tan * 8f);
            Debug.Log("FRF: created Main Camera with CameraFollow — assign its target to the player car.");
        }

        EditorSceneManager.MarkSceneDirty(EditorSceneManager.GetActiveScene());
        Debug.Log("FRF: Coast Circuit built under '" + root.name + "'. Next: place car prefabs behind the start line " +
                  "(raceStartProgress -14, -14, -21, -21, ...), wire the StartFinish trigger to NotifyLapLine, press Play.");
    }

    struct Sample { public Vector3 pos; public Vector3 tan; }

    static float Cubic(float p0, float p1, float p2, float p3, float tension, float t)
    {
        float t0 = tension * (p2 - p0);
        float t1 = tension * (p3 - p1);
        float c0 = p1, c1 = t0;
        float c2 = -3f * p1 + 3f * p2 - 2f * t0 - t1;
        float c3 = 2f * p1 - 2f * t0 + t1;
        return c0 + c1 * t + c2 * t * t + c3 * t * t * t;
    }

    // Closed Catmull-Rom (same Hermite form as server/track.js), uniform samples.
    static List<Sample> SampleClosed(Vector2[] pts, int perSegment)
    {
        var outList = new List<Sample>();
        int n = pts.Length;
        for (int i = 0; i < n; i++)
        {
            Vector2 p0 = pts[(i - 1 + n) % n], p1 = pts[i], p2 = pts[(i + 1) % n], p3 = pts[(i + 2) % n];
            for (int j = 0; j < perSegment; j++)
            {
                float t = j / (float)perSegment;
                float x = Cubic(p0.x, p1.x, p2.x, p3.x, 0.5f, t);
                float z = Cubic(p0.y, p1.y, p2.y, p3.y, 0.5f, t);
                outList.Add(new Sample { pos = new Vector3(x, 0f, z) });
            }
        }
        for (int i = 0; i < outList.Count; i++)
        {
            var prev = outList[(i - 1 + outList.Count) % outList.Count].pos;
            var next = outList[(i + 1) % outList.Count].pos;
            var tan = (next - prev);
            tan.y = 0f;
            var s = outList[i];
            s.tan = tan.normalized;
            outList[i] = s;
        }
        return outList;
    }

    static GameObject Ribbon(string name, List<Sample> samples, float halfWidth, float y, Material mat)
    {
        int count = samples.Count;
        var verts = new Vector3[count * 2];
        var normals = new Vector3[count * 2];
        var uvs = new Vector2[count * 2];
        for (int i = 0; i < count; i++)
        {
            var s = samples[i];
            var n = new Vector3(s.tan.z, 0f, -s.tan.x); // horizontal normal
            verts[i * 2] = s.pos + n * halfWidth + Vector3.up * y;
            verts[i * 2 + 1] = s.pos - n * halfWidth + Vector3.up * y;
            normals[i * 2] = Vector3.up;
            normals[i * 2 + 1] = Vector3.up;
            uvs[i * 2] = new Vector2(0f, i * 0.1f);
            uvs[i * 2 + 1] = new Vector2(1f, i * 0.1f);
        }
        var tris = new int[count * 6];
        for (int i = 0; i < count; i++)
        {
            int a = i * 2, b = i * 2 + 1, c = ((i + 1) % count) * 2, d = c + 1;
            tris[i * 6] = a; tris[i * 6 + 1] = b; tris[i * 6 + 2] = c;
            tris[i * 6 + 3] = b; tris[i * 6 + 4] = d; tris[i * 6 + 5] = c;
        }
        var mesh = new Mesh { name = name + "Mesh" };
        mesh.vertices = verts;
        mesh.normals = normals;
        mesh.uv = uvs;
        mesh.triangles = tris;
        mesh.RecalculateBounds();

        var go = new GameObject(name);
        var filter = go.AddComponent<MeshFilter>();
        filter.sharedMesh = mesh;
        var renderer = go.AddComponent<MeshRenderer>();
        if (mat != null) renderer.sharedMaterial = mat;
        return go;
    }

    static float YawOf(Vector3 tan) { return Mathf.Atan2(tan.x, tan.z) * Mathf.Rad2Deg; }

    static void BuildGantry(Transform parent, Sample start)
    {
        var gantry = new GameObject("StartGantry");
        gantry.transform.SetParent(parent, false);
        gantry.transform.position = start.pos;
        gantry.transform.rotation = Quaternion.Euler(0f, YawOf(start.tan), 0f);
        var postMat = Lit(0xd7263d);
        foreach (float side in new[] { -11f, 11f })
        {
            var post = GameObject.CreatePrimitive(PrimitiveType.Cube);
            post.name = "GantryPost";
            post.transform.SetParent(gantry.transform, false);
            post.transform.localPosition = new Vector3(side, 3f, 0f);
            post.transform.localScale = new Vector3(0.8f, 6f, 0.8f);
            post.GetComponent<Renderer>().sharedMaterial = postMat;
        }
        var beam = GameObject.CreatePrimitive(PrimitiveType.Cube);
        beam.name = "GantryBeam";
        beam.transform.SetParent(gantry.transform, false);
        beam.transform.localPosition = new Vector3(0f, 6.2f, 0f);
        beam.transform.localScale = new Vector3(23f, 1f, 0.8f);
        beam.GetComponent<Renderer>().sharedMaterial = postMat;
    }

    static void BuildGates(Transform parent, List<Sample> samples, RaceManager raceManager)
    {
        // Start/finish marker (wire its trigger to RaceManager.NotifyLapLine manually).
        var startGate = Gate(parent, samples[0], "StartFinish (wire NotifyLapLine)");
        startGate.GetComponent<Renderer>().sharedMaterial = Lit(0xffffff);

        for (int i = 1; i < CheckpointCount; i++)
        {
            var s = samples[Mathf.FloorToInt(samples.Count * (i / (float)CheckpointCount))];
            var gate = Gate(parent, s, "Checkpoint " + i);
            var cp = gate.AddComponent<Checkpoint>();
            cp.index = i;
            cp.raceManager = raceManager;
            gate.GetComponent<Renderer>().sharedMaterial = Lit(0x2e7bff);
        }
    }

    static GameObject Gate(Transform parent, Sample s, string name)
    {
        var gate = GameObject.CreatePrimitive(PrimitiveType.Cube);
        gate.name = name;
        gate.transform.SetParent(parent, false);
        gate.transform.position = s.pos + Vector3.up * 1.5f;
        gate.transform.rotation = Quaternion.Euler(0f, YawOf(s.tan), 0f);
        gate.transform.localScale = new Vector3(20f, 3f, 1f);
        var col = gate.GetComponent<BoxCollider>();
        col.isTrigger = true;
        return gate;
    }

    static void BuildPickups(Transform parent, List<Sample> samples)
    {
        var fractions = new[] { 0.12f, 0.27f, 0.42f, 0.58f, 0.74f, 0.90f };
        var types = new[]
        {
            BoosterPickup.PickupType.Boost, BoosterPickup.PickupType.Shield, BoosterPickup.PickupType.Handling,
            BoosterPickup.PickupType.Boost, BoosterPickup.PickupType.Shield, BoosterPickup.PickupType.Handling,
        };
        var colors = new[] { 0xffd23f, 0x57c8ff, 0x7dff9a, 0xffd23f, 0x57c8ff, 0x7dff9a };
        for (int i = 0; i < fractions.Length; i++)
        {
            var s = samples[Mathf.FloorToInt(samples.Count * fractions[i])];
            var n = new Vector3(s.tan.z, 0f, -s.tan.x);
            float lane = i % 2 == 0 ? -3.2f : 3.2f;
            var pad = GameObject.CreatePrimitive(PrimitiveType.Cylinder);
            pad.name = "Pickup_" + types[i];
            pad.transform.SetParent(parent, false);
            pad.transform.position = s.pos + n * lane + Vector3.up * 0.15f;
            pad.transform.localScale = new Vector3(4.4f, 0.3f, 4.4f);
            var rend = pad.GetComponent<Renderer>();
            rend.sharedMaterial = Lit(colors[i]);
            var col = pad.GetComponent<Collider>();
            col.isTrigger = true;
            var pickup = pad.AddComponent<BoosterPickup>();
            pickup.type = types[i];
            pickup.effectSeconds = types[i] == BoosterPickup.PickupType.Boost ? 3f : 6f;
            pickup.padRenderer = rend;
        }
    }

    static Material Lit(int hexColor)
    {
        var shader = Shader.Find("Universal Render Pipeline/Lit")
            ?? Shader.Find("Standard")
            ?? Shader.Find("Diffuse")
            ?? Shader.Find("Unlit/Color");
        if (shader == null) return null;
        var mat = new Material(shader);
        if (mat.HasProperty("_BaseColor")) mat.SetColor("_BaseColor", ColorFromHex(hexColor));
        else if (mat.HasProperty("_Color")) mat.SetColor("_Color", ColorFromHex(hexColor));
        return mat;
    }

    static Color ColorFromHex(int hex)
    {
        return new Color(((hex >> 16) & 0xFF) / 255f, ((hex >> 8) & 0xFF) / 255f, (hex & 0xFF) / 255f);
    }
}
