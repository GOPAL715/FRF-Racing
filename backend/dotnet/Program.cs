// FRF Race — ASP.NET Core backend (scaffold, .NET 8)
// Mirrors server/server.js 1:1. Requires the .NET 8 SDK (not present in the
// prototype environment, so this file is a starting point, not yet compiled).
//   cd backend/dotnet && dotnet run        -> http://localhost:5000
// Production swap-ins: PostgreSQL (profiles/results), Redis (queues/lobbies),
// JWT auth instead of the opaque token below, and a hosted dashboard via
// OpenTelemetry. Keep endpoints stateless so API instances scale horizontally.
// Parity note: leaderboard/version/PATCH below mirror the Node server's
// shapes; Bearer-token enforcement (Node requirePlayer) is not yet mirrored
// here — this skeleton intentionally stays auth-lite like the original.
using System.Collections.Concurrent;
using System.Security.Cryptography;

var builder = WebApplication.CreateBuilder(args);
builder.Services.AddCors(o => o.AddDefaultPolicy(p => p.AllowAnyOrigin().AllowAnyMethod().AllowAnyHeader()));
var app = builder.Build();
app.UseCors();

var players = new ConcurrentDictionary<string<Player>>();
var tickets = new ConcurrentDictionary<string<Ticket>>();
var lobbies = new ConcurrentDictionary<string<Lobby>>();
var history = new ConcurrentDictionary<string, List<RaceRecord>>();
var races = new System.Collections.Concurrent.ConcurrentBag<RaceRecord>();
const int RaceSize = 8, TickRate = 30; // dedicated race server tick (tune 30-60)

string Hex(int bytes) => Convert.ToHexString(RandomNumberGenerator.GetBytes(bytes)).ToLowerInvariant();

// POST /api/v1/auth/guest
app.MapPost("/api/v1/auth/guest", (GuestRequest req) =>
{
    var playerId = "p_" + Hex(6);
    var player = new Player(playerId, req.DisplayName ?? "Racer", req.Color ?? "#ff8c1a", Races: 0, Wins: 0);
    players[playerId] = player;
    history[playerId] = new();
    return Results.Created($"/api/v1/players/{playerId}/profile",
        new { playerId, token = Hex(18), expiresInSec = 3600, profile = player });
});

// POST /api/v1/matchmaking/tickets
app.MapPost("/api/v1/matchmaking/tickets", (TicketRequest req) =>
{
    if (!players.ContainsKey(req.PlayerId)) return Results.Unauthorized();
    var ticketId = "t_" + Hex(6);
    var ticket = new Ticket(ticketId, req.PlayerId, "queued", req.Region ?? "auto", req.Mode ?? "circuit", null, null, null, req.Laps ?? 3);
    tickets[ticketId] = ticket;
    _ = Task.Delay(800).ContinueWith(_ =>
    {
        if (ticket.Status != "queued") return;
        var me = players[req.PlayerId];
        var racers = BuildField(me);
        var lobbyId = "lobby_" + Hex(4);
        var raceId = "race_" + Hex(6);
        lobbies[lobbyId] = new Lobby(lobbyId, raceId, ticket.Mode, ticket.Region, ticket.Laps, racers);
        tickets[ticketId] = ticket with
        {
            Status = "matched", LobbyId = lobbyId, RaceId = raceId,
            Server = new RaceServer("127.0.0.1:7777", ticket.Region, TickRate)
        };
    });
    return Results.Created($"/api/v1/matchmaking/tickets/{ticketId}", new { ticketId, status = "queued" });
});

// GET / DELETE /api/v1/matchmaking/tickets/{ticketId}
app.MapGet("/api/v1/matchmaking/tickets/{id}", (string id) =>
    tickets.TryGetValue(id, out var t) ? Results.Ok(t) : Results.NotFound());
app.MapDelete("/api/v1/matchmaking/tickets/{id}", (string id) =>
{ tickets.TryRemove(id, out _); return Results.Ok(new { ok = true }); });

// GET /api/v1/lobbies/{lobbyId}
app.MapGet("/api/v1/lobbies/{id}", (string id) =>
    lobbies.TryGetValue(id, out var l) ? Results.Ok(l) : Results.NotFound());

// POST /api/v1/races/{raceId}/results
app.MapPost("/api/v1/races/{raceId}/results", (string raceId, ResultRequest req) =>
{
    var positions = req.Placements.Select(x => x.Position).OrderBy(x => x).ToList();
    bool valid = req.Placements.Count >= 1 && req.Placements.Count <= 64
        && positions.Select((pos, i) => pos == i + 1).All(x => x)
        && req.Placements.All(x => x.TimeMs > 0);
    if (!valid) return Results.BadRequest(new { error = "placements must be a 1..n permutation (n<=64) with positive timeMs" });

    var record = new RaceRecord(raceId, req.PlayerId, req.PlayerPosition, req.DurationMs, req.Mode, req.Laps, req.PenaltySeconds, req.StuntScore, req.Placements, DateTime.UtcNow, req.TrackId);
    races.Add(record);
    if (req.PlayerId != null && players.TryGetValue(req.PlayerId, out var pl))
    {
        players[req.PlayerId] = pl with { Races = pl.Races + 1, Wins = pl.Wins + (req.PlayerPosition == 1 ? 1 : 0) };
        history.GetOrAdd(req.PlayerId, _ => new()).Insert(0, record);
    }
    return Results.Created($"/api/v1/races/{raceId}/results", new { ok = true, raceId });
});

// GET /api/v1/players/{playerId}/profile  &  /race-history
app.MapGet("/api/v1/players/{id}/profile", (string id) =>
    players.TryGetValue(id, out var pl) ? Results.Ok(pl) : Results.NotFound());
app.MapGet("/api/v1/players/{id}/race-history", (string id) =>
    players.ContainsKey(id)
        ? Results.Ok(new { playerId = id, history = history.TryGetValue(id, out var h) ? h : new List<RaceRecord>() })
        : Results.NotFound());

// PATCH /api/v1/players/{playerId}/profile  {displayName?, color?}
app.MapPatch("/api/v1/players/{id}/profile", (string id, PatchProfileRequest req) =>
{
    if (!players.TryGetValue(id, out var pl)) return Results.NotFound();
    var displayName = !string.IsNullOrWhiteSpace(req.DisplayName) ? req.DisplayName.Trim() : pl.DisplayName;
    if (displayName.Length > 20) displayName = displayName[..20];
    var color = !string.IsNullOrEmpty(req.Color) && System.Text.RegularExpressions.Regex.IsMatch(req.Color, "^#[0-9a-fA-F]{6}$") ? req.Color : pl.Color;
    var updated = pl with { DisplayName = displayName, Color = color };
    players[id] = updated;
    return Results.Ok(updated);
});

// GET /api/v1/leaderboard?trackId=coast&limit=10&offset=0 — best time per player on a track
app.MapGet("/api/v1/leaderboard", (string? trackId, int? limit, int? offset) =>
{
    var track = trackId ?? "coast";
    if (!new[] { "coast", "canyon", "forest", "harbor", "ice" }.Contains(track))
        return Results.BadRequest(new { error = "unknown trackId" });
    int lim = Math.Clamp(limit ?? 10, 1, 50);
    int off = Math.Clamp(offset ?? 0, 0, 100000);
    var entries = races
        .Where(r => r.TrackId == track && r.PlayerId != null && r.DurationMs > 0)
        .GroupBy(r => r.PlayerId!)
        .Select(g => g.OrderBy(r => r.DurationMs).First())
        .OrderBy(r => r.DurationMs)
        .Skip(off).Take(lim)
        .Select(r => new
        {
            playerId = r.PlayerId,
            displayName = players.TryGetValue(r.PlayerId!, out var p) ? p.DisplayName : "Racer",
            timeMs = r.DurationMs,
            raceId = r.RaceId,
            finishedAt = r.FinishedAt
        })
        .ToList();
    return Results.Ok(new { trackId = track, entries });
});

// GET /api/v1/version
app.MapGet("/api/v1/version", () => Results.Ok(new
{
    version = "3.0.0", // keep in sync with package.json
    commit = Environment.GetEnvironmentVariable("GIT_SHA"),
    runtime = "dotnet",
    tickRate = TickRate
}));

app.MapGet("/api/v1/health", () => Results.Ok(new { ok = true, service = "frf-race-api", tickRate = TickRate }));
app.Run();

// --- The 8-driver field: the real player + 7 rivals (bots until real queues fill) ---
static List<LobbyRacer> BuildField(Player me)
{
    string[] names = { "Vex", "Nova", "Blaze", "Riko", "Talon", "Mira", "Juno" };
    string[] colors = { "#2e7bff", "#ff2e4d", "#2ee66b", "#b44dff", "#22d3ee", "#f5f5f5", "#ff6ec7" };
    float[] lanes = { -3.4f, 3.2f, -1.2f, 4.2f, 0.4f, -4.4f, 1.8f };
    var racers = new List<LobbyRacer> { new(me.PlayerId, me.DisplayName, me.Color, 0, 2.6f, false) };
    var used = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { me.Color };
    for (int i = 0; i < 5; i++) // solo field: player + 5 bots (multiplayer rooms are humans-only — see Node server)
    {
        var color = colors[i % colors.Length];
        if (used.Contains(color)) color = colors.First(c => !used.Contains(c));
        used.Add(color);
        racers.Add(new LobbyRacer("bot_" + Hex(3), names[i], color, 21.5f + (i % 4) * 1.4f + (i == 0 ? 1.0f : 0), lanes[i], true));
    }
    return racers;
}

record Player(string PlayerId, string DisplayName, string Color, int Races, int Wins);
record RaceServer(string Host, string Region, int TickRate);
record Ticket(string TicketId, string PlayerId, string Status, string Region, string Mode, string? LobbyId, string? RaceId, RaceServer? Server, int Laps);
record LobbyRacer(string PlayerId, string DisplayName, string Color, float Skill, float Lane, bool IsBot);
record Lobby(string LobbyId, string RaceId, string Mode, string Region, int Laps, List<LobbyRacer> Racers);
record GuestRequest(string? DisplayName, string? Color);
record TicketRequest(string PlayerId, string? Region, string? Mode, int? Laps);
record Placement(string PlayerName, int Position, long TimeMs);
record ResultRequest(string? PlayerId, List<Placement> Placements, int? PlayerPosition, long DurationMs, string? Mode, int? Laps, float PenaltySeconds, int StuntScore, string? TrackId);
record PatchProfileRequest(string? DisplayName, string? Color);
record RaceRecord(string RaceId, string? PlayerId, int? PlayerPosition, long DurationMs, string? Mode, int? Laps, float PenaltySeconds, int StuntScore, List<Placement> Placements, DateTime FinishedAt, string? TrackId);
