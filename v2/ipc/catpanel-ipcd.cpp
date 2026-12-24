#include "layout.hpp"

#include <algorithm>
#include <atomic>
#include <cctype>
#include <cerrno>
#include <cmath>
#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <fcntl.h>
#include <fstream>
#include <poll.h>
#include <sched.h>
#include <string>
#include <string_view>
#include <sys/mman.h>
#include <sys/random.h>
#include <sys/stat.h>
#include <unistd.h>
#include <vector>

using namespace catpanel::ipc;

namespace
{

constexpr int glibc_pshared_bit = 128;
constexpr std::size_t max_line = 65536;

volatile std::sig_atomic_t stop_requested = 0;

extern "C" void on_signal(int)
{
    stop_requested = 1;
}

struct Options
{
    long long dead_seconds = 10;
    long long sweep_ms = 2000;
    long long lock_timeout_ms = 1000;
    long long stuck_seconds = 30;
    bool break_stuck = true;
    std::string persona = "catpanel-test-peer";
    long long friendid = 0;
    bool exit_with_parent = false;
    long long read_interval_ms = 10;
    bool lifo = false;
};

long long monotonic_ms()
{
    timespec ts{};
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return static_cast<long long>(ts.tv_sec) * 1000 + ts.tv_nsec / 1000000;
}

void sleep_ms(long long ms)
{
    timespec ts{ static_cast<time_t>(ms / 1000), static_cast<long>((ms % 1000) * 1000000) };
    while (nanosleep(&ts, &ts) != 0 && errno == EINTR && !stop_requested)
    {
    }
}

std::string escape(std::string_view text)
{
    std::string out;
    for (unsigned char c : text)
    {
        if (c == '"' || c == '\\')
        {
            out += '\\';
            out += static_cast<char>(c);
        }
        else if (c < 0x20 || c >= 0x7f)
        {
            char buffer[8];
            std::snprintf(buffer, sizeof buffer, "\\u%04x", c);
            out += buffer;
        }
        else
            out += static_cast<char>(c);
    }
    return out;
}

std::string hex(const void *data, std::size_t size)
{
    static const char digits[] = "0123456789abcdef";
    const auto *bytes = static_cast<const unsigned char *>(data);
    std::string out;
    for (std::size_t i = 0; i < size && bytes[i] != 0; ++i)
    {
        out += digits[bytes[i] >> 4];
        out += digits[bytes[i] & 15];
    }
    return out;
}

bool from_hex(std::string_view text, std::string &out)
{
    auto value = [](char c) -> int {
        if (c >= '0' && c <= '9')
            return c - '0';
        if (c >= 'a' && c <= 'f')
            return c - 'a' + 10;
        if (c >= 'A' && c <= 'F')
            return c - 'A' + 10;
        return -1;
    };
    if (text.size() % 2)
        return false;
    out.clear();
    for (std::size_t i = 0; i < text.size(); i += 2)
    {
        const int high = value(text[i]);
        const int low = value(text[i + 1]);
        if (high < 0 || low < 0)
            return false;
        out += static_cast<char>(high * 16 + low);
    }
    return true;
}

bool parse_int(std::string_view text, long long min, long long max, long long &out)
{
    if (text.empty() || text.size() > 20)
        return false;
    const std::string copy{ text };
    char *end = nullptr;
    errno = 0;
    const long long value = std::strtoll(copy.c_str(), &end, 10);
    if (errno || end == copy.c_str() || *end != '\0' || value < min || value > max)
        return false;
    out = value;
    return true;
}

bool valid_name(std::string_view name)
{
    if (name.empty() || name.size() > 100 || name[0] == '.')
        return false;
    return std::all_of(name.begin(), name.end(), [](char c) { return std::isalnum(static_cast<unsigned char>(c)) || c == '_' || c == '-' || c == '.'; });
}

std::vector<std::string_view> split(std::string_view line)
{
    std::vector<std::string_view> words;
    std::size_t pos = 0;
    while (pos < line.size())
    {
        while (pos < line.size() && line[pos] == ' ')
            ++pos;
        const std::size_t end = line.find(' ', pos);
        const std::size_t stop = end == std::string_view::npos ? line.size() : end;
        if (stop > pos)
            words.push_back(line.substr(pos, stop - pos));
        pos = stop;
    }
    return words;
}

unsigned long read_starttime(pid_t pid)
{
    std::ifstream file("/proc/" + std::to_string(pid) + "/stat");
    std::string line;
    if (!std::getline(file, line))
        return 0;
    const auto close = line.rfind(')');
    if (close == std::string::npos)
        return 0;
    const auto words = split(std::string_view{ line }.substr(close + 1));
    if (words.size() < 20)
        return 0;
    long long value = 0;
    return parse_int(words[19], 0, 0x7fffffffffffffffLL, value) ? static_cast<unsigned long>(value) : 0;
}

std::string read_comm(pid_t pid)
{
    std::ifstream file("/proc/" + std::to_string(pid) + "/comm");
    std::string line;
    std::getline(file, line);
    return line;
}

void emit(const std::string &line)
{
    if (std::fwrite(line.data(), 1, line.size(), stdout) != line.size() || std::fputc('\n', stdout) == EOF || std::fflush(stdout) != 0)
        stop_requested = 1;
}

std::string number(double value)
{
    if (!std::isfinite(value))
        return "null";
    char buffer[32];
    std::snprintf(buffer, sizeof buffer, "%.9g", value);
    return buffer;
}

const char *boolean(bool value)
{
    return value ? "true" : "false";
}

bool byte_true(const void *field)
{
    unsigned char byte;
    std::memcpy(&byte, field, 1);
    return byte != 0;
}

class Segment
{
public:
    std::string name;
    std::string path;
    Memory *memory = nullptr;
    bool created = false;
    dev_t device = 0;
    ino_t inode = 0;

    Segment() = default;
    Segment(const Segment &) = delete;
    Segment &operator=(const Segment &) = delete;

    ~Segment()
    {
        if (memory)
            munmap(memory, sizeof(Memory));
    }

    bool attach(std::string_view segment, std::string &error, bool &missing)
    {
        missing = false;
        name = segment;
        path = "/dev/shm/" + name;
        const int fd = open(path.c_str(), O_RDWR | O_NOFOLLOW | O_CLOEXEC);
        if (fd < 0)
        {
            missing = errno == ENOENT;
            error = errno == ELOOP ? path + " is a symlink" : path + ": " + std::strerror(errno);
            return false;
        }
        struct stat info{};
        if (fstat(fd, &info) != 0)
            error = path + ": " + std::strerror(errno);
        else if (!S_ISREG(info.st_mode))
            error = path + " is not a regular file";
        else if (info.st_uid != geteuid())
            error = path + " is owned by uid " + std::to_string(info.st_uid) + ", not by this user; another IPC server owns it";
        else if (info.st_size != static_cast<off_t>(sizeof(Memory)))
            error = path + " has " + std::to_string(info.st_size) + " bytes, not " + std::to_string(sizeof(Memory)) + " (another IPC layout)";
        else if (info.st_nlink != 1)
            error = path + " has " + std::to_string(info.st_nlink) + " hard links";
        if (!error.empty())
        {
            close(fd);
            return false;
        }
        return map(fd, info, error);
    }

    bool create(std::string_view segment, std::string &error, bool &exists)
    {
        exists = false;
        name = segment;
        path = "/dev/shm/" + name;
        unsigned long long nonce = 0;
        if (getrandom(&nonce, sizeof nonce, 0) != static_cast<ssize_t>(sizeof nonce))
            nonce = static_cast<unsigned long long>(monotonic_ms());
        char suffix[32];
        std::snprintf(suffix, sizeof suffix, "%016llx", nonce);
        const std::string temp = "/dev/shm/.catpanel-ipcd-" + std::to_string(getpid()) + "-" + suffix;
        const int fd = open(temp.c_str(), O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
        if (fd < 0)
        {
            error = temp + ": " + std::strerror(errno);
            return false;
        }
        struct stat info{};
        if (fchmod(fd, 0600) != 0 || ftruncate(fd, sizeof(Memory)) != 0 || fstat(fd, &info) != 0)
        {
            error = temp + ": " + std::strerror(errno);
            close(fd);
            unlink(temp.c_str());
            return false;
        }
        if (!map(fd, info, error))
        {
            unlink(temp.c_str());
            return false;
        }
        initialize();
        if (renameat2(AT_FDCWD, temp.c_str(), AT_FDCWD, path.c_str(), RENAME_NOREPLACE) != 0)
        {
            exists = errno == EEXIST;
            error = path + ": " + std::strerror(errno);
            unlink(temp.c_str());
            munmap(memory, sizeof(Memory));
            memory = nullptr;
            return false;
        }
        created = true;
        return true;
    }

    bool still_ours() const
    {
        struct stat info{};
        return lstat(path.c_str(), &info) == 0 && info.st_dev == device && info.st_ino == inode;
    }

private:
    bool map(int fd, const struct stat &info, std::string &error)
    {
        void *address = mmap(nullptr, sizeof(Memory), PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
        const int saved = errno;
        close(fd);
        if (address == MAP_FAILED)
        {
            error = path + ": mmap: " + std::strerror(saved);
            return false;
        }
        memory = static_cast<Memory *>(address);
        device = info.st_dev;
        inode = info.st_ino;
        return true;
    }

    void initialize()
    {
        std::memset(static_cast<void *>(memory), 0, sizeof(Memory));
        for (auto &peer : memory->peer_data)
            peer.free = true;
        PoolBlock zeroth{};
        zeroth.free = true;
        zeroth.size = pool_size;
        std::memcpy(memory->pool, &zeroth, sizeof zeroth);
        pthread_mutexattr_t attributes;
        pthread_mutexattr_init(&attributes);
        pthread_mutexattr_setpshared(&attributes, PTHREAD_PROCESS_SHARED);
        pthread_mutex_init(&memory->mutex, &attributes);
        pthread_mutexattr_destroy(&attributes);
        memory->global_data.magic_number = magic_number;
    }
};

bool lock(Memory *memory, long long timeout_ms)
{
    const long long deadline = monotonic_ms() + timeout_ms;
    for (int attempt = 0;; ++attempt)
    {
        if (pthread_mutex_trylock(&memory->mutex) == 0)
            return true;
        if (monotonic_ms() >= deadline || stop_requested)
            return false;
        if (attempt < 64)
            sched_yield();
        else
            sleep_ms(1);
    }
}

void unlock(Memory *memory)
{
    pthread_mutex_unlock(&memory->mutex);
}

bool pshared(const Memory *memory)
{
    return (memory->mutex.__data.__kind & glibc_pshared_bit) != 0;
}

int owner_tid(const Memory *memory)
{
    return __atomic_load_n(&memory->mutex.__data.__owner, __ATOMIC_RELAXED);
}

bool alive(const PeerData &peer, long long dead_seconds)
{
    return !byte_true(&peer.free) && static_cast<long long>(std::time(nullptr)) - static_cast<long long>(peer.heartbeat) < dead_seconds;
}

std::string peer_json(const Memory *memory, unsigned id, int server_slot)
{
    const PeerData &peer = memory->peer_data[id];
    const UserData &user = memory->peer_user_data[id];
    const Ingame &game = user.ingame;
    const Accumulated &total = user.accumulated;
    std::string out = "{\"id\":" + std::to_string(id);
    out += ",\"server\":" + std::string(boolean(static_cast<int>(id) == server_slot));
    out += ",\"pid\":" + std::to_string(peer.pid) + ",\"starttime\":" + std::to_string(peer.starttime) + ",\"heartbeat\":" + std::to_string(peer.heartbeat);
    out += ",\"name\":\"" + hex(user.name, sizeof user.name) + "\",\"friendid\":" + std::to_string(user.friendid);
    out += ",\"textmode\":" + std::string(boolean(byte_true(&user.textmode))) + ",\"connected\":" + boolean(byte_true(&user.connected));
    out += ",\"user_heartbeat\":" + std::to_string(user.heartbeat) + ",\"ts_injected\":" + std::to_string(user.ts_injected);
    out += ",\"ts_connected\":" + std::to_string(user.ts_connected) + ",\"ts_disconnected\":" + std::to_string(user.ts_disconnected);
    out += ",\"accumulated\":[" + std::to_string(total.kills) + "," + std::to_string(total.deaths) + "," + std::to_string(total.score) + "," + std::to_string(total.shots) + "," + std::to_string(total.hits) + "," + std::to_string(total.headshots) + "]";
    out += ",\"ingame\":{\"good\":" + std::string(boolean(byte_true(&game.good)));
    out += ",\"kills\":" + std::to_string(game.kills) + ",\"deaths\":" + std::to_string(game.deaths) + ",\"score\":" + std::to_string(game.score);
    out += ",\"shots\":" + std::to_string(game.shots) + ",\"hits\":" + std::to_string(game.hits) + ",\"headshots\":" + std::to_string(game.headshots);
    out += ",\"team\":" + std::to_string(game.team) + ",\"role\":" + std::to_string(game.role) + ",\"life_state\":" + std::to_string(static_cast<int>(game.life_state));
    out += ",\"health\":" + std::to_string(game.health) + ",\"health_max\":" + std::to_string(game.health_max);
    out += ",\"x\":" + number(game.x) + ",\"y\":" + number(game.y) + ",\"z\":" + number(game.z);
    out += ",\"player_count\":" + std::to_string(game.player_count) + ",\"bot_count\":" + std::to_string(game.bot_count);
    out += ",\"server\":\"" + hex(game.server, sizeof game.server) + "\",\"mapname\":\"" + hex(game.mapname, sizeof game.mapname) + "\"}}";
    return out;
}

std::string summary_json(const Memory *memory, const char *re, int server_slot, long long lock_busy_ms, long long breaks, bool created)
{
    std::string out = "{\"re\":\"" + std::string(re) + "\",\"ok\":true,\"time\":" + std::to_string(std::time(nullptr));
    out += ",\"server_slot\":" + std::to_string(server_slot) + ",\"peer_count\":" + std::to_string(memory->peer_count);
    out += ",\"command_count\":" + std::to_string(memory->command_count) + ",\"magic\":" + std::to_string(memory->global_data.magic_number);
    out += ",\"pshared\":" + std::string(boolean(pshared(memory))) + ",\"lock_word\":" + std::to_string(__atomic_load_n(&memory->mutex.__data.__lock, __ATOMIC_RELAXED));
    out += ",\"lock_busy_ms\":" + std::to_string(lock_busy_ms) + ",\"lock_breaks\":" + std::to_string(breaks) + ",\"created\":" + boolean(created);
    return out;
}

std::string query_json(const Memory *memory, const char *re, int server_slot, long long lock_busy_ms, long long breaks, bool created)
{
    std::string out = summary_json(memory, re, server_slot, lock_busy_ms, breaks, created) + ",\"peers\":[";
    bool first = true;
    for (unsigned id = 0; id < max_peers; ++id)
    {
        if (byte_true(&memory->peer_data[id].free))
            continue;
        if (!first)
            out += ",";
        first = false;
        out += peer_json(memory, id, server_slot);
    }
    return out + "]}";
}

std::string error_json(const char *re, const std::string &message)
{
    return "{\"re\":\"" + std::string(re) + "\",\"ok\":false,\"error\":\"" + escape(message) + "\"}";
}

std::string send_command(Memory *memory, long long target, const std::string &text, int server_slot, long long dead_seconds, long long lock_timeout_ms, bool &busy)
{
    busy = false;
    if (text.empty())
        return error_json("send", "empty command");
    if (text.find('\0') != std::string::npos)
        return error_json("send", "the command contains a NUL byte");
    if (text.size() > max_long_command)
        return error_json("send", "the command is longer than " + std::to_string(max_long_command) + " bytes");
    if (target >= 0)
    {
        if (target == server_slot)
            return error_json("send", "peer " + std::to_string(target) + " is the IPC server");
        if (!alive(memory->peer_data[target], dead_seconds))
            return error_json("send", "peer " + std::to_string(target) + " is not connected");
    }
    if (!lock(memory, lock_timeout_ms))
    {
        busy = true;
        return error_json("send", "the IPC mutex is busy");
    }
    const unsigned long count = ++memory->command_count;
    const unsigned slot = static_cast<unsigned>(count % command_buffer);
    Command &command = memory->commands[slot];
    const bool is_long = text.size() >= long_threshold;
    std::memset(command.cmd_data, 0, sizeof command.cmd_data);
    command.payload_offset = 0;
    command.payload_size = 0;
    if (is_long)
    {
        unsigned char *region = memory->pool + static_cast<std::size_t>(slot) * slot_region;
        PoolBlock header{};
        header.free = false;
        header.size = text.size() + 1;
        std::memcpy(region, &header, sizeof header);
        std::memcpy(region + sizeof header, text.data(), text.size());
        region[sizeof header + text.size()] = 0;
        command.payload_offset = static_cast<unsigned long>(slot) * slot_region + sizeof(PoolBlock);
        command.payload_size = static_cast<unsigned int>(text.size() + 1);
        command.cmd_type = execute_client_cmd_long;
    }
    else
    {
        std::memcpy(command.cmd_data, text.data(), text.size());
        command.cmd_type = execute_client_cmd;
    }
    command.sender = -1;
    command.target_peer = static_cast<int>(target);
    std::atomic_thread_fence(std::memory_order_release);
    __atomic_store_n(&command.command_number, static_cast<unsigned int>(count), __ATOMIC_RELEASE);
    unlock(memory);
    return "{\"re\":\"send\",\"ok\":true,\"command_number\":" + std::to_string(count) + ",\"slot\":" + std::to_string(slot) + ",\"type\":" + std::to_string(is_long ? execute_client_cmd_long : execute_client_cmd) + ",\"bytes\":" + std::to_string(text.size()) + "}";
}

class Server
{
public:
    Server(Segment &segment, const Options &options) : segment_(segment), memory_(segment.memory), options_(options)
    {
    }

    void claim_new()
    {
        claim(0);
    }

    bool prepare_adopted(std::string &error)
    {
        if (memory_->global_data.magic_number != magic_number)
        {
            event("{\"event\":\"magic_set\",\"was\":" + std::to_string(memory_->global_data.magic_number) + "}");
            memory_->global_data.magic_number = magic_number;
        }
        const PeerData &first = memory_->peer_data[0];
        reuse_first_ = byte_true(&first.free) || !alive(first, options_.dead_seconds);
        if (!reuse_first_ && first.pid > 0 && read_starttime(first.pid) == first.starttime && read_comm(first.pid) == "catpanel-ipcd" && first.pid != self_)
        {
            error = "the segment is managed by catpanel-ipcd pid " + std::to_string(first.pid);
            return false;
        }
        if (!reuse_first_)
        {
            const time_t seen = first.heartbeat;
            const long long until = monotonic_ms() + 2500;
            while (monotonic_ms() < until && !stop_requested)
                sleep_ms(100);
            reuse_first_ = byte_true(&first.free) || first.heartbeat == seen;
            if (reuse_first_)
                dead_first_pid_ = first.pid;
        }
        try_claim();
        return true;
    }

    int run()
    {
        emit(summary_json(memory_, "ready", slot_, 0, 0, segment_.created) + ",\"segment\":\"" + escape(segment_.name) + "\",\"pid\":" + std::to_string(self_) + "}");
        std::string buffer;
        long long next_beat = 0;
        long long next_sweep = monotonic_ms() + options_.sweep_ms;
        bool exit_requested = false;
        while (!stop_requested && !exit_requested)
        {
            long long now = monotonic_ms();
            if (now >= next_beat)
            {
                beat();
                next_beat = now + 1000;
            }
            if (now >= next_sweep)
            {
                sweep();
                next_sweep = monotonic_ms() + options_.sweep_ms;
            }
            const long long wait = std::clamp(std::min(next_beat, next_sweep) - monotonic_ms(), 0LL, 1000LL);
            pollfd input{ STDIN_FILENO, POLLIN, 0 };
            const int ready = poll(&input, 1, static_cast<int>(wait));
            if (ready < 0)
            {
                if (errno == EINTR)
                    continue;
                break;
            }
            if (ready == 0)
                continue;
            char chunk[8192];
            const ssize_t got = read(STDIN_FILENO, chunk, sizeof chunk);
            if (got < 0)
            {
                if (errno == EINTR || errno == EAGAIN)
                    continue;
                break;
            }
            if (got == 0)
                break;
            buffer.append(chunk, static_cast<std::size_t>(got));
            std::size_t end;
            while (!exit_requested && (end = buffer.find('\n')) != std::string::npos)
            {
                std::string line = buffer.substr(0, end);
                buffer.erase(0, end + 1);
                if (!line.empty() && line.back() == '\r')
                    line.pop_back();
                exit_requested = !handle(line);
            }
            if (buffer.size() > max_line)
            {
                emit(error_json("error", "request line too long"));
                buffer.clear();
            }
        }
        finish(exit_requested);
        return 0;
    }

private:
    Segment &segment_;
    Memory *memory_;
    Options options_;
    pid_t self_ = getpid();
    unsigned long self_start_ = read_starttime(getpid());
    int slot_ = -1;
    bool reuse_first_ = true;
    pid_t dead_first_pid_ = 0;
    long long busy_since_ = 0;
    int busy_owner_ = 0;
    long long breaks_ = 0;
    bool stuck_reported_ = false;
    bool unlink_ = false;
    bool force_ = false;

    void event(const std::string &line)
    {
        emit(line);
    }

    long long busy_ms() const
    {
        return busy_since_ ? monotonic_ms() - busy_since_ : 0;
    }

    void claim(int slot)
    {
        PeerData &peer = memory_->peer_data[slot];
        peer.pid = self_;
        peer.starttime = self_start_;
        peer.heartbeat = std::time(nullptr);
        peer.free = false;
        std::memset(static_cast<void *>(&memory_->peer_user_data[slot]), 0, sizeof(UserData));
        unsigned count = 0;
        for (const auto &entry : memory_->peer_data)
            count += byte_true(&entry.free) ? 0 : 1;
        memory_->peer_count = count;
        slot_ = slot;
    }

    void try_claim()
    {
        if (!lock(memory_, options_.lock_timeout_ms))
        {
            note_busy();
            return;
        }
        clear_busy();
        int chosen = -1;
        const PeerData &first = memory_->peer_data[0];
        if (reuse_first_ && (byte_true(&first.free) || !alive(first, options_.dead_seconds) || first.pid == self_ || (dead_first_pid_ && first.pid == dead_first_pid_)))
            chosen = 0;
        for (unsigned id = 1; chosen < 0 && id < max_peers; ++id)
            if (byte_true(&memory_->peer_data[id].free))
                chosen = static_cast<int>(id);
        if (chosen >= 0)
            claim(chosen);
        unlock(memory_);
        if (chosen < 0)
            event("{\"event\":\"no_free_slot\"}");
        else
            event("{\"event\":\"slot_claimed\",\"slot\":" + std::to_string(chosen) + "}");
    }

    void beat()
    {
        if (slot_ < 0)
        {
            try_claim();
            return;
        }
        PeerData &peer = memory_->peer_data[slot_];
        if (peer.pid != self_)
        {
            event("{\"event\":\"slot_lost\",\"slot\":" + std::to_string(slot_) + "}");
            slot_ = -1;
            reuse_first_ = false;
            try_claim();
            return;
        }
        peer.free = false;
        peer.heartbeat = std::time(nullptr);
    }

    void clear_busy()
    {
        busy_since_ = 0;
        stuck_reported_ = false;
    }

    void note_busy()
    {
        const long long now = monotonic_ms();
        const int owner = owner_tid(memory_);
        if (!busy_since_ || owner != busy_owner_)
        {
            busy_since_ = now;
            busy_owner_ = owner;
            stuck_reported_ = false;
            return;
        }
        if (now - busy_since_ < options_.stuck_seconds * 1000)
            return;
        if (!options_.break_stuck)
        {
            if (!stuck_reported_)
                event("{\"event\":\"lock_stuck\",\"held_ms\":" + std::to_string(now - busy_since_) + ",\"owner_tid\":" + std::to_string(owner) + "}");
            stuck_reported_ = true;
            return;
        }
        unlock(memory_);
        ++breaks_;
        event("{\"event\":\"lock_broken\",\"held_ms\":" + std::to_string(now - busy_since_) + ",\"owner_tid\":" + std::to_string(owner) + "}");
        clear_busy();
    }

    void sweep()
    {
        if (!lock(memory_, options_.lock_timeout_ms))
        {
            note_busy();
            return;
        }
        clear_busy();
        const long long now = std::time(nullptr);
        unsigned count = 0;
        for (unsigned id = 0; id < max_peers; ++id)
        {
            PeerData &peer = memory_->peer_data[id];
            if (static_cast<int>(id) != slot_ && now - static_cast<long long>(peer.heartbeat) >= options_.dead_seconds)
                peer.free = true;
            count += byte_true(&peer.free) ? 0 : 1;
        }
        memory_->peer_count = count;
        unlock(memory_);
    }

    unsigned live_peers() const
    {
        unsigned count = 0;
        for (unsigned id = 0; id < max_peers; ++id)
            if (static_cast<int>(id) != slot_ && alive(memory_->peer_data[id], options_.dead_seconds))
                ++count;
        return count;
    }

    bool handle(const std::string &line)
    {
        const auto words = split(line);
        if (words.empty())
            return true;
        const std::string_view verb = words[0];
        if (verb == "query" && words.size() == 1)
            emit(query_json(memory_, "query", slot_, busy_ms(), breaks_, segment_.created));
        else if (verb == "status" && words.size() == 1)
            emit(summary_json(memory_, "status", slot_, busy_ms(), breaks_, segment_.created) + ",\"live_peers\":" + std::to_string(live_peers()) + "}");
        else if (verb == "sweep" && words.size() == 1)
        {
            sweep();
            emit(summary_json(memory_, "sweep", slot_, busy_ms(), breaks_, segment_.created) + ",\"live_peers\":" + std::to_string(live_peers()) + "}");
        }
        else if (verb == "send" && words.size() == 3)
        {
            long long target = 0;
            std::string text;
            if (!parse_int(words[1], -1, max_peers - 1, target))
                emit(error_json("send", "the target must be -1 or 0.." + std::to_string(max_peers - 1)));
            else if (!from_hex(words[2], text))
                emit(error_json("send", "the command must be hex encoded"));
            else
            {
                bool busy = false;
                emit(send_command(memory_, target, text, slot_, options_.dead_seconds, options_.lock_timeout_ms, busy));
                if (busy)
                    note_busy();
                else
                    clear_busy();
            }
        }
        else if (verb == "unlock" && words.size() == 1)
        {
            const bool was_locked = pthread_mutex_trylock(&memory_->mutex) != 0;
            unlock(memory_);
            if (was_locked)
                ++breaks_;
            clear_busy();
            emit("{\"re\":\"unlock\",\"ok\":true,\"was_locked\":" + std::string(boolean(was_locked)) + "}");
        }
        else if (verb == "exit" && (words.size() == 1 || (words.size() == 2 && words[1] == "unlink") || (words.size() == 3 && words[1] == "unlink" && words[2] == "force")))
        {
            unlink_ = words.size() >= 2;
            force_ = words.size() == 3;
            return false;
        }
        else
            emit(error_json("error", "unknown request: " + std::string(verb)));
        return true;
    }

    void finish(bool requested)
    {
        if (slot_ >= 0)
        {
            const bool locked = lock(memory_, options_.lock_timeout_ms);
            if (memory_->peer_data[slot_].pid == self_)
                memory_->peer_data[slot_].free = true;
            if (locked)
                unlock(memory_);
        }
        const unsigned live = live_peers();
        bool unlinked = false;
        if (unlink_ && (live == 0 || force_) && segment_.still_ours())
            unlinked = unlink(segment_.path.c_str()) == 0;
        if (requested)
            emit("{\"re\":\"exit\",\"ok\":true,\"unlinked\":" + std::string(boolean(unlinked)) + ",\"live_peers\":" + std::to_string(live) + "}");
    }
};

int run_peer(Memory *memory, const Options &options)
{
    const pid_t self = getpid();
    const pid_t parent = getppid();
    if (!lock(memory, 2000))
    {
        emit("{\"peer\":\"error\",\"error\":\"the IPC mutex is busy\"}");
        return 1;
    }
    int id = -1;
    for (unsigned slot = 0; slot < max_peers && id < 0; ++slot)
        if (byte_true(&memory->peer_data[slot].free))
            id = static_cast<int>(slot);
    if (id >= 0)
    {
        PeerData &peer = memory->peer_data[id];
        peer.free = false;
        peer.pid = self;
        peer.starttime = read_starttime(self);
    }
    unsigned long last = memory->command_count;
    unlock(memory);
    if (id < 0)
    {
        emit("{\"peer\":\"error\",\"error\":\"no free slot\"}");
        return 1;
    }
    UserData &user = memory->peer_user_data[id];
    const Accumulated keep = user.accumulated;
    std::memset(static_cast<void *>(&user), 0, sizeof user);
    user.accumulated = keep;
    std::snprintf(user.name, sizeof user.name, "%s", options.persona.c_str());
    user.friendid = static_cast<unsigned>(options.friendid);
    user.textmode = true;
    user.ts_injected = std::time(nullptr);
    user.heartbeat = std::time(nullptr);
    memory->peer_data[id].heartbeat = std::time(nullptr);
    emit("{\"peer\":\"ready\",\"id\":" + std::to_string(id) + ",\"pid\":" + std::to_string(self) + "}");
    long long next_beat = 0;
    long long next_read = 0;
    while (!stop_requested)
    {
        if (options.exit_with_parent && getppid() != parent)
            break;
        const long long now = monotonic_ms();
        if (now >= next_beat)
        {
            PeerData &peer = memory->peer_data[id];
            if (peer.pid == self)
            {
                peer.free = false;
                peer.heartbeat = std::time(nullptr);
            }
            user.heartbeat = std::time(nullptr);
            next_beat = now + 1000;
        }
        if (now < next_read)
        {
            sleep_ms(10);
            continue;
        }
        next_read = now + options.read_interval_ms;
        std::vector<std::string> batch;
        for (unsigned slot = 0; slot < command_buffer; ++slot)
        {
            const Command &command = memory->commands[slot];
            const unsigned long number = __atomic_load_n(&command.command_number, __ATOMIC_ACQUIRE);
            if (number <= last)
                continue;
            last = number;
            if (command.sender == id || (command.target_peer >= 0 && command.target_peer != id))
                continue;
            std::string text;
            if (command.payload_size)
            {
                const unsigned long offset = command.payload_offset;
                if (offset < pool_size && command.payload_size <= pool_size - offset)
                    text = hex(memory->pool + offset, command.payload_size);
            }
            else
                text = hex(command.cmd_data, sizeof command.cmd_data);
            batch.push_back("{\"peer\":\"command\",\"id\":" + std::to_string(id) + ",\"number\":" + std::to_string(number) + ",\"slot\":" + std::to_string(slot) + ",\"type\":" + std::to_string(command.cmd_type) + ",\"sender\":" + std::to_string(command.sender) + ",\"target\":" + std::to_string(command.target_peer) + ",\"text\":\"" + text + "\"}");
        }
        if (options.lifo)
            std::reverse(batch.begin(), batch.end());
        for (const auto &line : batch)
            emit(line);
        sleep_ms(10);
    }
    const bool locked = lock(memory, 1000);
    if (memory->peer_data[id].pid == self)
        memory->peer_data[id].free = true;
    if (locked)
        unlock(memory);
    return 0;
}

void print_layout()
{
    std::string out = "{";
    auto add = [&out](const char *key, std::size_t value) {
        if (out.size() > 1)
            out += ",";
        out += "\"" + std::string(key) + "\":" + std::to_string(value);
    };
    add("sizeof.memory", sizeof(Memory));
    add("sizeof.peer_data", sizeof(PeerData));
    add("sizeof.command", sizeof(Command));
    add("sizeof.user_data", sizeof(UserData));
    add("sizeof.server_data", sizeof(ServerData));
    add("sizeof.mutex", sizeof(pthread_mutex_t));
    add("sizeof.pool_block", sizeof(PoolBlock));
    add("sizeof.ingame", sizeof(Ingame));
    add("sizeof.accumulated", sizeof(Accumulated));
    add("memory.mutex", offsetof(Memory, mutex));
    add("memory.peer_count", offsetof(Memory, peer_count));
    add("memory.command_count", offsetof(Memory, command_count));
    add("memory.peer_data", offsetof(Memory, peer_data));
    add("memory.commands", offsetof(Memory, commands));
    add("memory.pool", offsetof(Memory, pool));
    add("memory.global_data", offsetof(Memory, global_data));
    add("memory.peer_user_data", offsetof(Memory, peer_user_data));
    add("peer_data.free", offsetof(PeerData, free));
    add("peer_data.heartbeat", offsetof(PeerData, heartbeat));
    add("peer_data.pid", offsetof(PeerData, pid));
    add("peer_data.starttime", offsetof(PeerData, starttime));
    add("command.command_number", offsetof(Command, command_number));
    add("command.target_peer", offsetof(Command, target_peer));
    add("command.sender", offsetof(Command, sender));
    add("command.payload_offset", offsetof(Command, payload_offset));
    add("command.payload_size", offsetof(Command, payload_size));
    add("command.cmd_type", offsetof(Command, cmd_type));
    add("command.cmd_data", offsetof(Command, cmd_data));
    add("pool_block.free", offsetof(PoolBlock, free));
    add("pool_block.size", offsetof(PoolBlock, size));
    add("pool_block.prev", offsetof(PoolBlock, prev));
    add("pool_block.next", offsetof(PoolBlock, next));
    add("user_data.name", offsetof(UserData, name));
    add("user_data.friendid", offsetof(UserData, friendid));
    add("user_data.textmode", offsetof(UserData, textmode));
    add("user_data.connected", offsetof(UserData, connected));
    add("user_data.heartbeat", offsetof(UserData, heartbeat));
    add("user_data.ts_injected", offsetof(UserData, ts_injected));
    add("user_data.ts_connected", offsetof(UserData, ts_connected));
    add("user_data.ts_disconnected", offsetof(UserData, ts_disconnected));
    add("user_data.accumulated", offsetof(UserData, accumulated));
    add("user_data.ingame", offsetof(UserData, ingame));
    add("ingame.good", offsetof(Ingame, good));
    add("ingame.kills", offsetof(Ingame, kills));
    add("ingame.deaths", offsetof(Ingame, deaths));
    add("ingame.score", offsetof(Ingame, score));
    add("ingame.shots", offsetof(Ingame, shots));
    add("ingame.hits", offsetof(Ingame, hits));
    add("ingame.headshots", offsetof(Ingame, headshots));
    add("ingame.team", offsetof(Ingame, team));
    add("ingame.role", offsetof(Ingame, role));
    add("ingame.life_state", offsetof(Ingame, life_state));
    add("ingame.health", offsetof(Ingame, health));
    add("ingame.health_max", offsetof(Ingame, health_max));
    add("ingame.x", offsetof(Ingame, x));
    add("ingame.y", offsetof(Ingame, y));
    add("ingame.z", offsetof(Ingame, z));
    add("ingame.player_count", offsetof(Ingame, player_count));
    add("ingame.bot_count", offsetof(Ingame, bot_count));
    add("ingame.server", offsetof(Ingame, server));
    add("ingame.mapname", offsetof(Ingame, mapname));
    add("pool_size", pool_size);
    add("max_peers", max_peers);
    add("command_buffer", command_buffer);
    add("command_data", command_data);
    add("magic_number", magic_number);
    add("max_long_command", max_long_command);
    emit(out + "}");
}

int usage()
{
    std::fprintf(stderr,
                 "usage: catpanel-ipcd serve <segment> [--dead-seconds N] [--sweep-ms N] [--lock-timeout-ms N] [--stuck-seconds N] [--no-break-stuck]\n"
                 "       catpanel-ipcd query <segment>\n"
                 "       catpanel-ipcd send <segment> <target|-1> <hex>\n"
                 "       catpanel-ipcd peer <segment> [--persona NAME] [--friendid N] [--exit-with-parent] [--read-interval-ms N] [--lifo]\n"
                 "       catpanel-ipcd layout\n");
    return 2;
}

bool parse_options(int argc, char **argv, int first, Options &options)
{
    for (int index = first; index < argc; ++index)
    {
        const std::string_view arg = argv[index];
        auto value = [&](long long min, long long max, long long &out) {
            return index + 1 < argc && parse_int(argv[++index], min, max, out);
        };
        if (arg == "--dead-seconds" ? !value(1, 86400, options.dead_seconds)
            : arg == "--sweep-ms" ? !value(10, 600000, options.sweep_ms)
            : arg == "--lock-timeout-ms" ? !value(1, 60000, options.lock_timeout_ms)
            : arg == "--stuck-seconds" ? !value(1, 86400, options.stuck_seconds)
            : arg == "--friendid" ? !value(0, 0xffffffffLL, options.friendid)
            : arg == "--read-interval-ms" ? !value(1, 60000, options.read_interval_ms)
            : false)
            return false;
        if (arg == "--no-break-stuck")
            options.break_stuck = false;
        else if (arg == "--exit-with-parent")
            options.exit_with_parent = true;
        else if (arg == "--lifo")
            options.lifo = true;
        else if (arg == "--persona")
        {
            if (index + 1 >= argc)
                return false;
            options.persona = argv[++index];
        }
        else if (arg != "--dead-seconds" && arg != "--sweep-ms" && arg != "--lock-timeout-ms" && arg != "--stuck-seconds" && arg != "--friendid" && arg != "--read-interval-ms")
            return false;
    }
    return true;
}

}

int main(int argc, char **argv)
{
    std::signal(SIGPIPE, SIG_IGN);
    struct sigaction action{};
    action.sa_handler = on_signal;
    sigemptyset(&action.sa_mask);
    for (const int number : { SIGTERM, SIGINT, SIGHUP })
        sigaction(number, &action, nullptr);
    if (argc < 2)
        return usage();
    const std::string_view mode = argv[1];
    if (mode == "layout" && argc == 2)
    {
        print_layout();
        return 0;
    }
    if (argc < 3 || !valid_name(argv[2]))
        return usage();
    Options options;
    std::string error;
    bool missing = false;
    Segment segment;
    if (mode == "serve")
    {
        if (!parse_options(argc, argv, 3, options))
            return usage();
        bool exists = false;
        bool adopted = segment.attach(argv[2], error, missing);
        if (!adopted && missing)
        {
            error.clear();
            if (!segment.create(argv[2], error, exists) && exists)
            {
                error.clear();
                adopted = segment.attach(argv[2], error, missing);
            }
        }
        if (!segment.memory)
        {
            emit(error_json("ready", error));
            return 1;
        }
        Server server(segment, options);
        if (segment.created)
            server.claim_new();
        else if (!server.prepare_adopted(error))
        {
            emit(error_json("ready", error));
            return 1;
        }
        return server.run();
    }
    if (mode == "query" && argc == 3)
    {
        if (!segment.attach(argv[2], error, missing))
        {
            emit(error_json("query", error));
            return 1;
        }
        emit(query_json(segment.memory, "query", -1, 0, 0, false));
        return 0;
    }
    if (mode == "send" && argc == 5)
    {
        long long target = 0;
        std::string text;
        if (!parse_int(argv[3], -1, max_peers - 1, target) || !from_hex(argv[4], text))
            return usage();
        if (!segment.attach(argv[2], error, missing))
        {
            emit(error_json("send", error));
            return 1;
        }
        bool busy = false;
        const std::string result = send_command(segment.memory, target, text, -1, options.dead_seconds, 2000, busy);
        emit(result);
        return result.find("\"ok\":true") != std::string::npos ? 0 : 1;
    }
    if (mode == "peer")
    {
        if (!parse_options(argc, argv, 3, options))
            return usage();
        if (!segment.attach(argv[2], error, missing))
        {
            emit("{\"peer\":\"error\",\"error\":\"" + escape(error) + "\"}");
            return 1;
        }
        return run_peer(segment.memory, options);
    }
    return usage();
}
