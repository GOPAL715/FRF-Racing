using System;
using System.Collections;
using System.Collections.Generic;
using UnityEngine;

/// <summary>
/// Owns the race clock for one session. On a dedicated server this runs
/// server-side only: it validates checkpoint order, computes placements from
/// continuous track progress, and reports results to the backend API.
/// Attach to an empty "RaceManager" object in the scene; register each car's
/// CarController (and its checkpoints) before the countdown ends.
/// </summary>
public class RaceManager : MonoBehaviour
{
    public int totalLaps = 3;
    public int checkpointCount = 8;        // gates per lap (start line = lap gate)
    public float countdownSeconds = 3.6f;

    /// <summary>Raised once when the local player's car finishes.</summary>
    public event Action<RacerResult> OnPlayerFinished;
    /// <summary>Raised for every finisher (server reports these to the API).</summary>
    public event Action<RacerResult> OnRacerFinished;

    public float RaceTime { get; private set; }
    public bool IsRacing { get; private set; }
    public bool IsCountdown { get; private set; }

    readonly List<Racer> racers = new List<Racer>();

    public class Racer
    {
        public string playerId;
        public string displayName;
        public CarController car;
        public float totalProgress;        // metres along track (continuous)
        public float lastProgress;
        public int lap = 1;
        public int nextCheckpoint = 1;     // 1..checkpointCount-1, then lap advances
        public bool finished;
        public float finishTime = float.PositiveInfinity;
    }

    public class RacerResult
    {
        public string playerId;
        public string displayName;
        public int position;
        public float timeSeconds;
    }

    public Racer RegisterRacer(string playerId, string displayName, CarController car)
    {
        var r = new Racer { playerId = playerId, displayName = displayName, car = car };
        // Start grid sits behind the line: progress starts negative.
        r.totalProgress = car != null ? car.raceStartProgress : 0f;
        r.lastProgress = r.totalProgress;
        racers.Add(r);
        return r;
    }

    public IEnumerator BeginCountdown()
    {
        IsCountdown = true;
        float t = countdownSeconds;
        while (t > 0.6f)
        {
            t -= Time.deltaTime;
            // Hook a 3-2-1-GO label here (uGUI Text / TMP_Text).
            yield return null;
        }
        IsCountdown = false;
        IsRacing = true;
        RaceTime = 0f;
    }

    void Update()
    {
        if (!IsRacing) return;
        RaceTime += Time.deltaTime;
    }

    /// <summary>Call from Checkpoint.OnTriggerEnter3D. Order is enforced:
    /// out-of-sequence checkpoints are ignored (anti shortcut-cheat).</summary>
    public void NotifyCheckpoint(Racer racer, int checkpointIndex)
    {
        if (racer == null || racer.finished || !IsRacing) return;
        if (checkpointIndex != racer.nextCheckpoint) return;

        if (checkpointIndex >= checkpointCount - 1 + 1 && checkpointIndex == checkpointCount)
        {
            // Wrapped past the last gate (or the start/finish gate itself):
            // handled by NotifyLapLine instead.
            return;
        }

        racer.nextCheckpoint++;
        if (racer.car != null)
        {
            // Remember this gate transform for R-reset.
            var gates = racer.car.GetComponentsInChildren<Checkpoint>();
            foreach (var g in gates) if (g.index == checkpointIndex) racer.car.LastCheckpoint = g.transform;
        }
    }

    /// <summary>Call when the car crosses the start/finish line in order.</summary>
    public void NotifyLapLine(Racer racer)
    {
        if (racer == null || racer.finished || !IsRacing) return;
        racer.nextCheckpoint = 1;
        racer.lap++;
        if (racer.lap > totalLaps)
        {
            racer.finished = true;
            racer.finishTime = RaceTime + (racer.car != null ? racer.car.PenaltySeconds : 0f);
            var result = new RacerResult
            {
                playerId = racer.playerId,
                displayName = racer.displayName,
                position = 0, // filled by GetStandings
                timeSeconds = racer.finishTime,
            };
            OnRacerFinished?.Invoke(result);
            if (racer.car != null && racer.car.isLocalPlayer) OnPlayerFinished?.Invoke(result);
        }
    }

    /// <summary>Live standings: finishers by time, then everyone by progress.</summary>
    public List<Racer> GetStandings()
    {
        var list = new List<Racer>(racers);
        list.Sort((a, b) =>
        {
            if (a.finished && b.finished) return a.finishTime.CompareTo(b.finishTime);
            if (a.finished) return -1;
            if (b.finished) return 1;
            return b.totalProgress.CompareTo(a.totalProgress);
        });
        return list;
    }

    public List<RacerResult> GetResults()
    {
        var standings = GetStandings();
        var results = new List<RacerResult>(standings.Count);
        for (int i = 0; i < standings.Count; i++)
        {
            var r = standings[i];
            results.Add(new RacerResult
            {
                playerId = r.playerId,
                displayName = r.displayName,
                position = i + 1,
                timeSeconds = r.finished ? r.finishTime : float.PositiveInfinity, // project DNFs server-side
            });
        }
        return results;
    }
}
