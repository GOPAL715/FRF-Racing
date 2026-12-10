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
/// </summary>
public class BackendClient : MonoBehaviour
{
    public string apiBaseUrl = "http://localhost:3000";
    public float ticketPollInterval = 0.45f;
    public float ticketPollTimeout = 6f;

    [Serializable] public class GuestRequest { public string displayName; public string color = "#ff8c1a"; }
    [Serializable] public class GuestResponse { public string playerId; public string token; public int expiresInSec; }
    [Serializable] public class TicketRequest { public string playerId; public string region = "auto"; public string mode = "circuit"; }
    [Serializable] public class TicketResponse { public string ticketId; public string status; public string lobbyId; public string raceId; }
    [Serializable] public class LobbyRacer { public string playerId; public string displayName; public string color; public float skill; public float lane; }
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

    public IEnumerator FindRace(string region, string mode, Action<LobbyResponse, TicketResponse> done)
    {
        if (string.IsNullOrEmpty(PlayerId)) { done?.Invoke(null, null); yield break; }
        var body = JsonUtility.ToJson(new TicketRequest { playerId = PlayerId, region = region, mode = mode });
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
