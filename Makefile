SERVER_DIR := server
NODE_MODULES := $(SERVER_DIR)/node_modules
export BROWSER_MCP_PORT ?= 8765

.PHONY: start install

.DEFAULT_GOAL := start

start: $(NODE_MODULES)
	node $(SERVER_DIR)/src/index.mjs

$(NODE_MODULES):
	npm install --prefix $(SERVER_DIR)

install: $(NODE_MODULES)