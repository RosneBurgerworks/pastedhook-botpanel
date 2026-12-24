#pragma once

#include <cstddef>
#include <ctime>
#include <pthread.h>
#include <sys/types.h>

namespace catpanel::ipc
{

constexpr unsigned max_peers = 255;
constexpr unsigned command_buffer = 510;
constexpr unsigned command_data = 64;
constexpr std::size_t slot_region = 4096;
constexpr std::size_t pool_size = command_buffer * slot_region;
constexpr unsigned magic_number = 0x0DEADCA7;
constexpr std::size_t long_threshold = 63;

constexpr unsigned execute_client_cmd = 1;
constexpr unsigned execute_client_cmd_long = 3;

struct PeerData
{
    bool free;
    time_t heartbeat;
    pid_t pid;
    unsigned long starttime;
};

struct Command
{
    unsigned int command_number;
    int target_peer;
    int sender;
    unsigned long payload_offset;
    unsigned int payload_size;
    unsigned int cmd_type;
    unsigned char cmd_data[command_data];
};

struct SharedPtrBytes
{
    void *pointer;
    void *control;
};

struct PoolBlock
{
    bool free;
    std::size_t size;
    SharedPtrBytes prev;
    SharedPtrBytes next;
};

constexpr std::size_t max_long_command = slot_region - sizeof(PoolBlock) - 1;

struct ServerData
{
    unsigned magic_number;
};

struct Accumulated
{
    int kills;
    int deaths;
    int score;
    int shots;
    int hits;
    int headshots;
};

struct Ingame
{
    bool good;
    int kills;
    int deaths;
    int score;
    int shots;
    int hits;
    int headshots;
    int team;
    int role;
    char life_state;
    int health;
    int health_max;
    float x;
    float y;
    float z;
    int player_count;
    int bot_count;
    char server[24];
    char mapname[32];
};

struct UserData
{
    char name[32];
    unsigned friendid;
    bool textmode;
    bool connected;
    time_t heartbeat;
    time_t ts_injected;
    time_t ts_connected;
    time_t ts_disconnected;
    Accumulated accumulated;
    Ingame ingame;
};

struct Memory
{
    pthread_mutex_t mutex;
    unsigned int peer_count;
    unsigned long command_count;
    PeerData peer_data[max_peers];
    Command commands[command_buffer];
    unsigned char pool[pool_size];
    ServerData global_data;
    UserData peer_user_data[max_peers];
};

static_assert(sizeof(void *) == 8, "the cathook IPC layout is the x86-64 one");
static_assert(sizeof(pthread_mutex_t) == 40);
static_assert(sizeof(time_t) == 8);
static_assert(sizeof(PeerData) == 32);
static_assert(offsetof(PeerData, free) == 0 && offsetof(PeerData, heartbeat) == 8 && offsetof(PeerData, pid) == 16 && offsetof(PeerData, starttime) == 24);
static_assert(sizeof(Command) == 96);
static_assert(offsetof(Command, command_number) == 0 && offsetof(Command, target_peer) == 4 && offsetof(Command, sender) == 8);
static_assert(offsetof(Command, payload_offset) == 16 && offsetof(Command, payload_size) == 24 && offsetof(Command, cmd_type) == 28 && offsetof(Command, cmd_data) == 32);
static_assert(sizeof(PoolBlock) == 48);
static_assert(offsetof(PoolBlock, free) == 0 && offsetof(PoolBlock, size) == 8 && offsetof(PoolBlock, prev) == 16 && offsetof(PoolBlock, next) == 32);
static_assert(sizeof(ServerData) == 4);
static_assert(sizeof(Accumulated) == 24);
static_assert(sizeof(Ingame) == 124);
static_assert(offsetof(Ingame, good) == 0 && offsetof(Ingame, kills) == 4 && offsetof(Ingame, team) == 28 && offsetof(Ingame, role) == 32);
static_assert(offsetof(Ingame, life_state) == 36 && offsetof(Ingame, health) == 40 && offsetof(Ingame, health_max) == 44);
static_assert(offsetof(Ingame, x) == 48 && offsetof(Ingame, y) == 52 && offsetof(Ingame, z) == 56);
static_assert(offsetof(Ingame, player_count) == 60 && offsetof(Ingame, bot_count) == 64 && offsetof(Ingame, server) == 68 && offsetof(Ingame, mapname) == 92);
static_assert(sizeof(UserData) == 224);
static_assert(offsetof(UserData, name) == 0 && offsetof(UserData, friendid) == 32 && offsetof(UserData, textmode) == 36 && offsetof(UserData, connected) == 37);
static_assert(offsetof(UserData, heartbeat) == 40 && offsetof(UserData, ts_injected) == 48 && offsetof(UserData, ts_connected) == 56 && offsetof(UserData, ts_disconnected) == 64);
static_assert(offsetof(UserData, accumulated) == 72 && offsetof(UserData, ingame) == 96);
static_assert(offsetof(Memory, mutex) == 0 && offsetof(Memory, peer_count) == 40 && offsetof(Memory, command_count) == 48);
static_assert(offsetof(Memory, peer_data) == 56 && offsetof(Memory, commands) == 8216 && offsetof(Memory, pool) == 57176);
static_assert(offsetof(Memory, global_data) == 2146136 && offsetof(Memory, peer_user_data) == 2146144);
static_assert(sizeof(Memory) == 2203264);
static_assert(max_long_command == 4047);

}
