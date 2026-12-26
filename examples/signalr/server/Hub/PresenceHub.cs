using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.SignalR;

// Dumb relay: forwards PresenceReceived to the caller's room group. It parses one payload per connection, when that connection closes.
public partial class PresenceHub : Hub
{
    private const string LastPayloadKey = "last-payload";

    [GeneratedRegex("^[A-Za-z0-9_-]{1,256}\\z")]
    private static partial Regex RoomNamePattern();

    // A missing room is "main". A name with other characters is null: refuse the connection, never merge it into "main".
    private static string? RoomFor(HttpContext? context)
    {
        var values = context?.Request.Query["room"];
        if (values is { Count: > 1 }) return null;
        var candidate = values?.ToString();
        if (string.IsNullOrEmpty(candidate)) return "main";
        return RoomNamePattern().IsMatch(candidate) ? candidate : null;
    }

    public override async Task OnConnectedAsync()
    {
        var room = RoomFor(Context.GetHttpContext());
        if (room is null)
        {
            await Clients.Caller.SendAsync("Refused", 4007, "invalid room");
            Context.Abort();
            return;
        }
        await Groups.AddToGroupAsync(Context.ConnectionId, room);
        await base.OnConnectedAsync();
    }

    public Task OnPresence(string payload)
    {
        var room = RoomFor(Context.GetHttpContext());
        if (room is null) return Task.CompletedTask;
        Context.Items[LastPayloadKey] = payload;
        return Clients.OthersInGroup(room).SendAsync("PresenceReceived", payload);
    }

    // A crashed client never says goodbye: without this its cursor stays until the stale timeout.
    public override async Task OnDisconnectedAsync(Exception? exception)
    {
        if (RoomFor(Context.GetHttpContext()) is { } room && LeavePayload(LastPayload()) is { } leave)
            await Clients.OthersInGroup(room).SendAsync("PresenceReceived", leave);
        await base.OnDisconnectedAsync(exception);
    }

    private string? LastPayload() => Context.Items.TryGetValue(LastPayloadKey, out var payload) ? payload as string : null;

    // Null for a client that sent nothing, or not jsonCodec: the stale timeout covers it.
    private static string? LeavePayload(string? lastPayload)
    {
        if (lastPayload is null) return null;
        try
        {
            if (JsonNode.Parse(Convert.FromBase64String(lastPayload)) is not JsonObject message) return null;
            message["sequence"] = message["sequence"]!.GetValue<long>() + 1;
            message["cursor"] = null;
            message["leave"] = true;
            message.Remove("event");
            return Convert.ToBase64String(JsonSerializer.SerializeToUtf8Bytes(message));
        }
        catch (Exception error) when (error is FormatException or JsonException or ArgumentException or InvalidOperationException or NullReferenceException)
        {
            return null;
        }
    }
}
