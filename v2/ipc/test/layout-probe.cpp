#include <cstddef>
#include <cstdio>
#include <string>
#include <SimpleIPC/ipcb.hpp>
#include "cathookipc.hpp"

using mem_t = cat_ipc::IPCMemory<server_data_s, user_data_s>;
using ingame_t = decltype(user_data_s::ingame);
using accumulated_t = decltype(user_data_s::accumulated);

static void emit(const std::string &line)
{
    std::printf("%s\n", line.c_str());
}

void print_layout()
{
    std::string out = "{";
    auto add = [&out](const char *key, std::size_t value) {
        if (out.size() > 1)
            out += ",";
        out += "\"" + std::string(key) + "\":" + std::to_string(value);
    };
    add("sizeof.memory", sizeof(mem_t));
    add("sizeof.peer_data", sizeof(cat_ipc::PeerData));
    add("sizeof.command", sizeof(cat_ipc::Command));
    add("sizeof.user_data", sizeof(user_data_s));
    add("sizeof.server_data", sizeof(server_data_s));
    add("sizeof.mutex", sizeof(boost::interprocess::interprocess_mutex));
    add("sizeof.pool_block", sizeof(simple_ipc::CatMemoryPool::PoolBlock));
    add("sizeof.ingame", sizeof(ingame_t));
    add("sizeof.accumulated", sizeof(accumulated_t));
    add("memory.mutex", offsetof(mem_t, mutex));
    add("memory.peer_count", offsetof(mem_t, peer_count));
    add("memory.command_count", offsetof(mem_t, command_count));
    add("memory.peer_data", offsetof(mem_t, peer_data));
    add("memory.commands", offsetof(mem_t, commands));
    add("memory.pool", offsetof(mem_t, pool));
    add("memory.global_data", offsetof(mem_t, global_data));
    add("memory.peer_user_data", offsetof(mem_t, peer_user_data));
    add("peer_data.free", offsetof(cat_ipc::PeerData, free));
    add("peer_data.heartbeat", offsetof(cat_ipc::PeerData, heartbeat));
    add("peer_data.pid", offsetof(cat_ipc::PeerData, pid));
    add("peer_data.starttime", offsetof(cat_ipc::PeerData, starttime));
    add("command.command_number", offsetof(cat_ipc::Command, command_number));
    add("command.target_peer", offsetof(cat_ipc::Command, target_peer));
    add("command.sender", offsetof(cat_ipc::Command, sender));
    add("command.payload_offset", offsetof(cat_ipc::Command, payload_offset));
    add("command.payload_size", offsetof(cat_ipc::Command, payload_size));
    add("command.cmd_type", offsetof(cat_ipc::Command, cmd_type));
    add("command.cmd_data", offsetof(cat_ipc::Command, cmd_data));
    add("pool_block.free", offsetof(simple_ipc::CatMemoryPool::PoolBlock, free));
    add("pool_block.size", offsetof(simple_ipc::CatMemoryPool::PoolBlock, size));
    add("pool_block.prev", offsetof(simple_ipc::CatMemoryPool::PoolBlock, prev));
    add("pool_block.next", offsetof(simple_ipc::CatMemoryPool::PoolBlock, next));
    add("user_data.name", offsetof(user_data_s, name));
    add("user_data.friendid", offsetof(user_data_s, friendid));
    add("user_data.textmode", offsetof(user_data_s, textmode));
    add("user_data.connected", offsetof(user_data_s, connected));
    add("user_data.heartbeat", offsetof(user_data_s, heartbeat));
    add("user_data.ts_injected", offsetof(user_data_s, ts_injected));
    add("user_data.ts_connected", offsetof(user_data_s, ts_connected));
    add("user_data.ts_disconnected", offsetof(user_data_s, ts_disconnected));
    add("user_data.accumulated", offsetof(user_data_s, accumulated));
    add("user_data.ingame", offsetof(user_data_s, ingame));
    add("ingame.good", offsetof(ingame_t, good));
    add("ingame.kills", offsetof(ingame_t, kills));
    add("ingame.deaths", offsetof(ingame_t, deaths));
    add("ingame.score", offsetof(ingame_t, score));
    add("ingame.shots", offsetof(ingame_t, shots));
    add("ingame.hits", offsetof(ingame_t, hits));
    add("ingame.headshots", offsetof(ingame_t, headshots));
    add("ingame.team", offsetof(ingame_t, team));
    add("ingame.role", offsetof(ingame_t, role));
    add("ingame.life_state", offsetof(ingame_t, life_state));
    add("ingame.health", offsetof(ingame_t, health));
    add("ingame.health_max", offsetof(ingame_t, health_max));
    add("ingame.x", offsetof(ingame_t, x));
    add("ingame.y", offsetof(ingame_t, y));
    add("ingame.z", offsetof(ingame_t, z));
    add("ingame.player_count", offsetof(ingame_t, player_count));
    add("ingame.bot_count", offsetof(ingame_t, bot_count));
    add("ingame.server", offsetof(ingame_t, server));
    add("ingame.mapname", offsetof(ingame_t, mapname));
    add("pool_size", cat_ipc::pool_size);
    add("max_peers", cat_ipc::max_peers);
    add("command_buffer", cat_ipc::command_buffer);
    add("command_data", cat_ipc::command_data);
    add("magic_number", cathook_magic_number);
    add("max_long_command", 4096 - sizeof(simple_ipc::CatMemoryPool::PoolBlock) - 1);
    emit(out + "}");
}

int main()
{
    print_layout();
}
