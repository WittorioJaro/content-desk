.PHONY: test test-app test-server test-editor test-recorder app install install-cli install-server run bench shots clean

# Everything: app tests (Rust core, plus a differential test against the reference JavaScript model that
# needs node) and the Swift server checks.
test: test-app test-server test-editor test-recorder

test-app:
	cd app && cargo test

test-server:
	swift run WritingDeskChecks

# The Record step's mistake marks, segmentation performance, and crash-safe audio checks (recorder/Tests/MarksCheck.swift).
test-recorder:
	mkdir -p recorder/build
	swiftc -O -parse-as-library recorder/Tests/MarksCheck.swift recorder/Engine/TakeAnalysis.swift recorder/Engine/SyncEngine.swift -o recorder/build/markscheck
	recorder/build/markscheck

# The Edit step's toolkit (editor/): timeline model, cuts, grades. Needs node.
test-editor:
	cd editor && npm test --silent

# Builds "app/target/bundle/Content Desk.app" (needs Rust: https://rustup.rs, and Xcode's tools for the recorder)
app:
	app/scripts/bundle.sh

install: app
	-osascript -e 'quit app "Content Desk"' 2>/dev/null
	-osascript -e 'quit app "Writing Desk"' 2>/dev/null
	@for i in 1 2 3 4 5 6 7 8 9 10; do pgrep -xq "content-desk|writing-desk|Writing Desk" || break; sleep 0.5; done
	rm -rf "/Applications/Content Desk.app" "/Applications/Writing Desk.app"
	ditto "app/target/bundle/Content Desk.app" "/Applications/Content Desk.app"
	@if [ -f "$$HOME/Library/LaunchAgents/local.writingdesk.server.plist" ]; then ./scripts/install-server.sh; fi
	@if [ -x "$$HOME/.local/bin/content-desk" ]; then ./scripts/install-cli.sh >/dev/null; fi
	open "/Applications/Content Desk.app"

install-cli:
	./scripts/install-cli.sh

install-server:
	./scripts/install-server.sh

# Run from source (for development; uses your real data folder unless CONTENT_DESK_HOME is set; build the
# recorder first for the Record step: cd recorder && swift build -c release)
run:
	cd app && cargo run -p content-desk-app

# Benchmarks a release build on a 200-piece workspace (needs node)
bench:
	cd app && cargo build --release -p content-desk-app && bench/run.sh /tmp/wd-bench

# Screenshots of every view from a seeded workspace (needs node)
shots:
	cd app && cargo build --release -p content-desk-app
	rm -rf /tmp/wd-shots-home && node app/bench/seed.js /tmp/wd-shots-home
	CONTENT_DESK_HOME=/tmp/wd-shots-home WD_SHOTS=/tmp/wd-shots app/target/release/content-desk

clean:
	rm -rf .build app/target
