// LittleFS of the PC for spool_test.cpp: files in memory, with power losses. As on LittleFS a
// file written is committed only at close(), a rename replaces the target in one step and a
// power loss (an exception, after FakeFS::budget operations) keeps only what was committed.
#ifndef FAKE_LITTLEFS_H
#define FAKE_LITTLEFS_H

#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include <map>
#include <string>
#include <vector>

#define FILE_READ "r"
#define FILE_WRITE "w"
#define FILE_APPEND "a"

struct PowerLoss {};

class FakeFS;

class File {
 public:
  File() {}
  File(FakeFS *fs, const std::string &path, const std::vector<uint8_t> &data, bool writable)
      : fs_(fs), path_(path), data_(data), writable_(writable), open_(true) {}
  explicit operator bool() const { return open_; }
  size_t size() const { return data_.size(); }
  bool seek(uint32_t position) {
    if (position > data_.size()) return false;
    position_ = position;
    return true;
  }
  size_t read(uint8_t *buffer, size_t length);
  size_t write(const uint8_t *buffer, size_t length);
  void close();

 private:
  FakeFS *fs_ = nullptr;
  std::string path_;
  std::vector<uint8_t> data_;
  size_t position_ = 0;
  bool writable_ = false;
  bool open_ = false;
};

class FakeFS {
 public:
  std::map<std::string, std::vector<uint8_t>> files;
  // Operations (write, close of a written file, remove, rename) before the power loss, -1: never
  long budget = -1;
  // Bytes the writes of the file named limited take at most, then they stop (flash full);
  // -1: no limit
  std::string limited;
  long room = -1;

  void step() {
    if (budget == 0) throw PowerLoss();
    if (budget > 0) budget--;
  }
  bool begin(bool) { return true; }
  size_t totalBytes() { return 1024 * 1024; }
  File open(const char *path, const char *mode) {
    auto found = files.find(path);
    if (strcmp(mode, FILE_READ) == 0) {
      if (found == files.end()) return File();
      return File(this, path, found->second, false);
    }
    std::vector<uint8_t> data;
    if (strcmp(mode, FILE_APPEND) == 0 && found != files.end()) data = found->second;
    File file(this, path, data, true);
    if (strcmp(mode, FILE_APPEND) == 0) file.seek((uint32_t)data.size());
    return file;
  }
  bool exists(const char *path) { return files.count(path) > 0; }
  bool remove(const char *path) {
    step();
    return files.erase(path) > 0;
  }
  bool rename(const char *from, const char *to) {
    step();
    auto found = files.find(from);
    if (found == files.end()) return false;
    std::vector<uint8_t> data = found->second;
    files.erase(found);
    files[to] = data;
    return true;
  }
};

extern FakeFS LittleFS;

inline size_t File::read(uint8_t *buffer, size_t length) {
  size_t left = data_.size() - position_;
  if (length > left) length = left;
  memcpy(buffer, data_.data() + position_, length);
  position_ += length;
  return length;
}

inline size_t File::write(const uint8_t *buffer, size_t length) {
  if (!writable_) return 0;
  fs_->step();
  if (path_ == fs_->limited && fs_->room >= 0) {
    if ((long)length > fs_->room) length = (size_t)fs_->room;
    fs_->room -= (long)length;
  }
  if (position_ + length > data_.size()) data_.resize(position_ + length);
  memcpy(data_.data() + position_, buffer, length);
  position_ += length;
  return length;
}

inline void File::close() {
  if (!open_) return;
  open_ = false;
  if (!writable_) return;
  fs_->step();
  fs_->files[path_] = data_;
}

#endif
