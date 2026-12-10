using UnityEngine;

/// <summary>
/// A checkpoint gate across the track. Put this on a wide, thin trigger volume
/// (BoxCollider, IsTrigger = true) spanning the road at the gate. The start/
/// finish line is a separate gate wired to RaceManager.NotifyLapLine.
/// Gates are numbered 1..checkpointCount-1 per lap (see RaceManager).
/// </summary>
[RequireComponent(typeof(Collider))]
public class Checkpoint : MonoBehaviour
{
    [Min(1)] public int index = 1;
    public RaceManager raceManager;

    void Reset()
    {
        var c = GetComponent<Collider>();
        c.isTrigger = true;
    }

    void OnTriggerEnter(Collider other)
    {
        var car = other.GetComponentInParent<CarController>();
        if (car == null || raceManager == null) return;

        // Find this car's racer record. In the dedicated-server build use the
        // server-side registry keyed by the car's NetworkObject id instead of
        // whichever instance happens to be local.
        foreach (var r in raceManager.GetStandings())
        {
            if (r.car == car)
            {
                raceManager.NotifyCheckpoint(r, index);
                break;
            }
        }
    }
}
