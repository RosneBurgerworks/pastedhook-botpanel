#include <cerrno>
#include <csignal>
#include <cstdio>
#include <cstring>
#include <ctime>
#include <poll.h>
#include <string>
#include <unistd.h>
#include <SimpleIPC/ipcb.hpp>
#include "cathookipc.hpp"

using peer_t = cat_ipc::Peer<server_data_s, user_data_s>;

static volatile std::sig_atomic_t stop_requested = 0;

extern "C" void on_signal(int)
{
    stop_requested = 1;
}

static std::string hex(const void *data, std::size_t size)
{
    static const char digits[] = "0123456789abcdef";
    const auto *bytes = static_cast<const unsigned char *>(data);
    std::string out;
    for (std::size_t i = 0; i < size && bytes[i]; ++i)
    {
        out += digits[bytes[i] >> 4];
        out += digits[bytes[i] & 15];
    }
    return out;
}

static void emit(const std::string &line)
{
    std::printf("%s\n", line.c_str());
    std::fflush(stdout);
}

int main(int argc, char **argv)
{
    if (argc != 4)
    {
        std::fprintf(stderr, "usage: simpleipc-peer <segment> <persona> <friendid>\n");
        return 2;
    }
    std::signal(SIGTERM, on_signal);
    std::signal(SIGINT, on_signal);
    std::unique_ptr<peer_t> peer;
    try
    {
        peer = std::make_unique<peer_t>(argv[1], false, false);
        peer->Connect();
    }
    catch (const std::exception &error)
    {
        emit(std::string("{\"peer\":\"error\",\"error\":\"") + error.what() + "\"}");
        return 1;
    }
    const auto report = [&](const cat_ipc::Command &command, const char *text) {
        emit("{\"peer\":\"command\",\"id\":" + std::to_string(peer->client_id) + ",\"number\":" + std::to_string(command.command_number) + ",\"type\":" + std::to_string(command.cmd_type) + ",\"sender\":" + std::to_string(command.sender) + ",\"target\":" + std::to_string(command.target_peer) + ",\"text\":\"" + hex(text, 1 << 20) + "\"}");
    };
    peer->SetCommandHandler(ipc_commands::execute_client_cmd, [&](const cat_ipc::Command &command, const void *) { report(command, reinterpret_cast<const char *>(&command.cmd_data)); });
    peer->SetCommandHandler(ipc_commands::execute_client_cmd_long, [&](const cat_ipc::Command &command, const void *payload) { report(command, static_cast<const char *>(payload)); });
    user_data_s &data = peer->memory->peer_user_data[peer->client_id];
    const auto accumulated = data.accumulated;
    std::memset(&data, 0, sizeof data);
    data.accumulated = accumulated;
    std::strncpy(data.name, argv[2], sizeof(data.name) - 1);
    data.friendid = static_cast<unsigned>(std::strtoul(argv[3], nullptr, 10));
    data.textmode = true;
    data.ts_injected = std::time(nullptr);
    data.heartbeat = std::time(nullptr);
    emit("{\"peer\":\"ready\",\"id\":" + std::to_string(peer->client_id) + ",\"pid\":" + std::to_string(getpid()) + "}");
    std::string buffer;
    while (!stop_requested)
    {
        peer->ProcessCommands();
        data.heartbeat = std::time(nullptr);
        pollfd input{ STDIN_FILENO, POLLIN, 0 };
        if (poll(&input, 1, 5) <= 0)
            continue;
        char chunk[4096];
        const ssize_t got = read(STDIN_FILENO, chunk, sizeof chunk);
        if (got <= 0)
            break;
        buffer.append(chunk, static_cast<std::size_t>(got));
        std::size_t end;
        while ((end = buffer.find('\n')) != std::string::npos)
        {
            const std::string line = buffer.substr(0, end);
            buffer.erase(0, end + 1);
            unsigned count = 0;
            int target = -1;
            unsigned length = 0;
            if (std::sscanf(line.c_str(), "send %u %d %u", &count, &target, &length) == 3)
            {
                const std::string text(length, 'y');
                for (unsigned i = 0; i < count; ++i)
                {
                    if (length >= 63)
                        peer->SendMessage(nullptr, target, ipc_commands::execute_client_cmd_long, text.c_str(), text.size() + 1);
                    else
                    {
                        char small[cat_ipc::command_data]{};
                        std::memcpy(small, text.data(), text.size());
                        peer->SendMessage(small, target, ipc_commands::execute_client_cmd, nullptr, 0);
                    }
                }
                emit("{\"peer\":\"sent\",\"count\":" + std::to_string(count) + ",\"command_count\":" + std::to_string(peer->memory->command_count) + "}");
            }
            else if (line == "quit")
                stop_requested = 1;
        }
    }
    peer.reset();
    return 0;
}
