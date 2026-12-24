CXX ?= g++
CXXFLAGS ?= -std=c++20 -O2 -Wall -Wextra -Werror -pedantic
BUILD ?= build

all: $(BUILD)/catpanel-ipcd

$(BUILD)/catpanel-ipcd: catpanel-ipcd.cpp layout.hpp
	mkdir -p $(BUILD)
	$(CXX) $(CXXFLAGS) -o $@.tmp catpanel-ipcd.cpp
	mv -f $@.tmp $@

clean:
	rm -rf $(BUILD)

.PHONY: all clean
