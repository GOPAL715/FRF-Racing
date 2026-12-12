using System;
using System.Collections;
using UnityEngine;
using UnityEngine.Networking;

/// <summary>
/// HTTP client for the FRF Race backend (see server/ or backend/dotnet/).
/// Flow: guest auth -> matchmaking ticket -> poll -> lobby -> race server ->
/// submit results. Driving inputs never go over HTTP; they travel on the
/// realtime connection to the dedicated race server.
/// Point apiBaseUrl at your deployment (localhost:3000 for local dev).
///
/// Realtime contract (mirrors server/race-server.js + game.js):
///  - connect the socket straight to TicketResponse.server.host (ws:// or
///    wss:// + the instance that matched you — it pins the race to that host);
///  - join with {type:"join", raceId, playerId, token: AuthToken} — the race
///    server rejects joins whose token doesn't belong to the claimed player;
///  - send {type:"input", gas, brake, left, right, drift} (and {type:"reset"});
///    the server expires an input ~0.7 s after receipt, so keep sending;
///  - snapshots carry per-car x/z/yaw/speedF/vx/vz — dead-reckon remote cars
///    with vx/vz, predict your own car, reconcile against snapshots;
///  - results are server-verified: the API stores the race server's own
///    placements (shared store), so a Unity race must run on the dedicated
///    server sim and submit through POST /races/{id}/results as below.
/// </summary>
public class BackendClient : MonoBehaviour
{
    public string apiBaseUrl = "http://localhost:3000";
    public float ticketPollInterval = 0.45f;
    // Solo tickets bot-fill after ~6 s and 2-human matches after a 2.5 s grace
    // window (see server/server.js matcher) — poll generously, like game.js.
    public float ticketPollTimeout = 20f;

    [Serializable] public class GuestRequest { public string displayName; public string color = "#ff8c1a"; }
    [Serializable] public class GuestResponse { public string playerId; public string token; public int expiresInSec; }
    [Serializable] public class TicketRequest { public string playerId; public string region = "auto"; public string mode = "circuit"; public int laps = 3; public string trackId = "coast"; public string displayName; public string color = "#ff8c1a"; }
    [Serializable] public class ServerInfo { public string host; public string region; public int tickRate; public string protocol; }
    [Serializable] public class TicketResponse { public string ticketId; public string status; public string lobbyId; public string raceId; public int laps; public string trackId; public ServerInfo server; }
    [Serializable] public class LobbyRacer { public string playerId; public string displayName; public string color; public float skill; public float lane; public bool isBot; }
    [Serializable] public class LobbyResponse { public string lobbyId; public string raceId; public string mode; public LobbyRacer[] racers; }
    [Serializable] public class Placement { public string playerName; public int position; public long timeMs; }
    [Serializable] public class ResultRequest { public string playerId; public Placement[] placements; public int playerPosition; public long durationMs; public string mode; public int laps; public float penaltySeconds; }

    public string PlayerId { get; private set; }
    public string AuthToken { get; private set; }

    public IEnumerator SignInAsGuest(string displayName, string colorHex, Action<bool> done)
    {
        var body = JsonUtility.ToJson(new GuestRequest { displayName = displayName, color = colorHex });
        yield return Post("/api/v1/auth/guest", body, json =>
        {
            var r = JsonUtility.FromJson<GuestResponse>(json);
            PlayerId = r.playerId; AuthToken = r.token;
        }, ok => done?.Invoke(ok));
    }

    public IEnumerator FindRace(string region, string mode, Action<LobbyResponse, TicketResponse> done, int laps = 3, string trackId = "coast", string displayName = null, string colorHex = "#ff8c1a")
    {
        if (string.IsNullOrEmpty(PlayerId)) { done?.Invoke(null, null); yield break; }
        var body = JsonUtility.ToJson(new TicketRequest { playerId = PlayerId, region = region, mode = mode, laps = laps, trackId = trackId, displayName = displayName, color = colorHex });
        TicketResponse ticket = null;
        yield return Post("/api/v1/matchmaking/tickets", body, json => ticket = JsonUtility.FromJson<TicketResponse>(json), _ => { });

        if (ticket == null) { done?.Invoke(null, null); yield break; }

        float waited = 0f;
        while (waited < ticketPollTimeout)
        {
            TicketResponse polled = null;
            yield return Get("/api/v1/matchmaking/tickets/" + ticket.ticketId, json => polled = JsonUtility.FromJson<TicketResponse>(json), _ => { });
            if (polled != null && polled.status == "matched")
            {
                LobbyResponse lobby = null;
                yield return Get("/api/v1/lobbies/" + polled.lobbyId, json => lobby = JsonUtility.FromJson<LobbyResponse>(json), _ => { });
                done?.Invoke(lobby, polled);
                yield break;
            }
            waited += ticketPollInterval;
            yield return new WaitForSeconds(ticketPollInterval);
        }
        done?.Invoke(null, ticket);
    }

    public IEnumerator SubmitResults(string raceId, ResultRequest result, Action<bool> done)
    {
        yield return Post("/api/v1/races/" + raceId + "/results", JsonUtility.ToJson(result), null, ok => done?.Invoke(ok));
    }

    IEnumerator Post(string path, string jsonBody, Action<string> onJson, Action<bool> onDone)
    {
        using (var req = UnityWebRequest.Put(apiBaseUrl + path, System.Text.Encoding.UTF8.GetBytes(jsonBody)))
        {
            req.method = "POST";
            req.SetRequestHeader("Content-Type", "application/json");
            if (!string.IsNullOrEmpty(AuthToken)) req.SetRequestHeader("Authorization", "Bearer " + AuthToken);
            yield return req.SendWebRequest();
            bool ok = req.result == UnityWebRequest.Result.Success;
            if (ok && onJson != null) onJson(req.downloadHandler.text);
            if (!ok) Debug.LogWarning("[FRF] POST " + path + " failed: " + req.error);
            onDone?.Invoke(ok);
        }
    }

    IEnumerator Get(string path, Action<string> onJson, Action<bool> onDone)
    {
        using (var req = UnityWebRequest.Get(apiBaseUrl + path))
        {
            if (!string.IsNullOrEmpty(AuthToken)) req.SetRequestHeader("Authorization", "Bearer " + AuthToken);
            yield return req.SendWebRequest();
            bool ok = req.result == UnityWebRequest.Result.Success;
            if (ok && onJson != null) onJson(req.downloadHandler.text);
            if (!ok) Debug.LogWarning("[FRF] GET " + path + " failed: " + req.error);
            onDone?.Invoke(ok);
        }
    }
}
