.PHONY: test test-app test-server app install install-cli install-server run server clean rs-test rs-app rs-run rs-install-demo rs-bench

# Everything: app unit tests (incl. two Macs syncing through the real Swift server), app end-to-end, server checks.
test: test-app test-server

test-app: app/node_modules
	cd app && npm test && npx electron test/e2e.js

test-server:
	swift run WritingDeskChecks

app/node_modules: app/package-lock.json
	cd app && npm ci
	touch app/node_modules

# Builds "app/dist/Writing Desk-darwin-arm64/Writing Desk.app"
app: app/node_modules
	cd app && npm run build

install: app
	-osascript -e 'quit app "Writing Desk"' 2>/dev/null
	rm -rf "/Applications/Writing Desk.app"
	ditto "app/dist/Writing Desk-darwin-arm64/Writing Desk.app" "/Applications/Writing Desk.app"
	@if [ -f "$$HOME/Library/LaunchAgents/local.writingdesk.server.plist" ]; then ./scripts/install-server.sh; fi
	env -u ELECTRON_RUN_AS_NODE -u TMP -u TEMP TMPDIR="$$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null || echo /tmp)" open "/Applications/Writing Desk.app"

install-cli:
	chmod +x scripts/install-cli.sh app/src/cli.js
	./scripts/install-cli.sh

install-server:
	./scripts/install-server.sh

# Run from source (for development)
run: app/node_modules
	cd app && npx electron .

clean:
	rm -rf .build app/dist

# ---- Experimental Rust build (rust/, see rust/README.md) ----
rs-test:
	cd rust && cargo test

rs-app:
	rust/scripts/bundle.sh

rs-run:
	cd rust && cargo run -p writing-desk-app

# Installs /Applications/Writing Desk RS.app on a copy of your data (never touches the real folder)
rs-install-demo:
	rust/scripts/install-demo.sh

rs-bench:
	rust/bench/run.sh /tmp/wd-bench
