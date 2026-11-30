.PHONY: test test-app test-server app install install-cli install-server run bench shots clean

# Everything: app tests (Rust core, plus a differential test against the reference JavaScript model that
# needs node) and the Swift server checks.
test: test-app test-server

test-app:
	cd app && cargo test

test-server:
	swift run WritingDeskChecks

# Builds "app/target/bundle/Writing Desk.app" (needs Rust: https://rustup.rs)
app:
	app/scripts/bundle.sh

install: app
	-osascript -e 'quit app "Writing Desk"' 2>/dev/null
	@for i in 1 2 3 4 5 6 7 8 9 10; do pgrep -xq "writing-desk|Writing Desk" || break; sleep 0.5; done
	rm -rf "/Applications/Writing Desk.app"
	ditto "app/target/bundle/Writing Desk.app" "/Applications/Writing Desk.app"
	@if [ -f "$$HOME/Library/LaunchAgents/local.writingdesk.server.plist" ]; then ./scripts/install-server.sh; fi
	@if [ -x "$$HOME/.local/bin/writing-desk" ]; then ./scripts/install-cli.sh >/dev/null; fi
	open "/Applications/Writing Desk.app"

install-cli:
	./scripts/install-cli.sh

install-server:
	./scripts/install-server.sh

# Run from source (for development; uses your real data folder unless WRITING_DESK_HOME is set)
run:
	cd app && cargo run -p writing-desk-app

# Benchmarks a release build on a 200-piece workspace (needs node)
bench:
	cd app && cargo build --release -p writing-desk-app && bench/run.sh /tmp/wd-bench

# Screenshots of every view from a seeded workspace (needs node)
shots:
	cd app && cargo build --release -p writing-desk-app
	rm -rf /tmp/wd-shots-home && node app/bench/seed.js /tmp/wd-shots-home
	WRITING_DESK_HOME=/tmp/wd-shots-home WD_SHOTS=/tmp/wd-shots app/target/release/writing-desk

clean:
	rm -rf .build app/target
