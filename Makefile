# Restart the tracker and its dashboard from this checkout.
#
# Both run as transient systemd user units (systemd-run --user): they outlive
# the shell that started them, log to the journal, and systemd starts the
# tracker afresh when it exits on a stuck database connection.
#
#   make restart             install if needed, build, stop both, migrate,
#                            start both
#   make restart-tracker     install if needed, build, restart the tracker
#                            only, without migrating
#   make restart-dashboard   the same for the dashboard
#   make stop | status | logs
#
# The configuration comes from ENV_FILE: KEY=value lines without quotes, which
# both systemd and sh can read (see the README).

ENV_FILE ?= $(HOME)/.config/galaxy-job-tracking/main.env
TRACKER_UNIT ?= galaxy-job-tracking
DASHBOARD_UNIT ?= galaxy-job-tracking-dashboard
# Seconds to wait for a process started outside systemd before killing it.
STOP_TIMEOUT ?= 90

NODE := $(shell command -v node)

RUN = systemd-run --user --collect --quiet \
	--working-directory=$(CURDIR) \
	--property=EnvironmentFile=$(ENV_FILE) \
	--property=Restart=on-failure \
	--property=RestartSec=60

# A node process running `dist/index.js <command>`, from any checkout.
match = ^[^ ]*node ([^ ]*/)?dist/index\.js $(1)$$

# $(call stop,unit,command): stop the unit, then any copy of the same command
# started by hand, which would otherwise keep the dashboard's port or run a
# second tracker against the database.
define stop
	@systemctl --user stop $(1) 2>/dev/null || true
	@pids=$$(pgrep -u "$$(id -u)" -f '$(call match,$(2))'); \
	if [ -n "$$pids" ]; then \
		echo "Stopping '$(2)' started outside systemd: $$pids"; \
		kill $$pids; \
		i=0; \
		while pgrep -u "$$(id -u)" -f '$(call match,$(2))' >/dev/null; do \
			i=$$((i + 1)); \
			if [ $$i -gt $(STOP_TIMEOUT) ]; then \
				echo "Still running after $(STOP_TIMEOUT)s, killing"; \
				pkill -KILL -u "$$(id -u)" -f '$(call match,$(2))'; \
				break; \
			fi; \
			sleep 1; \
		done; \
	fi
endef

# $(call start,unit,description,command): start the unit from its unit file
# if it has one (systemd-run cannot reuse that name), refusing when the file
# runs another checkout; otherwise as a transient unit.
define start
	@if [ -n "$$(systemctl --user show -P FragmentPath $(1))" ]; then \
		dir=$$(systemctl --user show -P WorkingDirectory $(1)); \
		if [ "$$dir" != "$(CURDIR)" ]; then \
			echo "$(1) has a unit file that runs from $$dir," \
				"not $(CURDIR); fix its WorkingDirectory with" \
				"'systemctl --user edit --full $(1)'" >&2; \
			exit 1; \
		fi; \
		echo "systemctl --user start $(1)"; \
		systemctl --user start $(1); \
	else \
		echo "systemd-run --user --unit=$(1) ... dist/index.js $(3)"; \
		$(RUN) --unit=$(1) --description='$(2)' \
			$(NODE) dist/index.js $(3); \
	fi
	@echo "Started $(1); make logs to follow it"
endef

.PHONY: restart restart-tracker restart-dashboard start-tracker \
	start-dashboard stop stop-tracker stop-dashboard status logs build \
	migrate check-env

# The prerequisites below run in the order listed.
.NOTPARALLEL:

# Prisma's migration engine sets locking_mode=EXCLUSIVE, so it fails with
# "database is locked" while any other process has the database open, the
# dashboard's reads included: migrate only with both stopped. If the
# migration fails, both stay stopped.
restart: check-env build stop migrate start-tracker start-dashboard

# These two do not migrate; use make restart after a schema change.
restart-tracker: check-env build stop-tracker start-tracker

restart-dashboard: check-env build stop-dashboard start-dashboard

start-tracker: check-env
	$(call start,$(TRACKER_UNIT),galaxy-job-tracking,start)

start-dashboard: check-env
	$(call start,$(DASHBOARD_UNIT),galaxy-job-tracking dashboard,dashboard)

stop: stop-tracker stop-dashboard

stop-tracker:
	$(call stop,$(TRACKER_UNIT),start)

stop-dashboard:
	$(call stop,$(DASHBOARD_UNIT),dashboard)

status:
	-@systemctl --user --no-pager status $(TRACKER_UNIT) $(DASHBOARD_UNIT)
	@echo "Started outside systemd:"
	-@pgrep -a -u "$$(id -u)" -f '$(call match,(start|dashboard))' || echo "  none"

logs:
	journalctl --user -u $(TRACKER_UNIT) -u $(DASHBOARD_UNIT) -n 50 -f

# npm writes node_modules/.package-lock.json on every install, so this
# reinstalls only when package-lock.json changed. npm 11 skips Prisma's
# install scripts, so the next rule generates the client.
node_modules/.package-lock.json: package-lock.json
	npm ci --no-audit --no-fund

node_modules/.prisma/client/index.js: prisma/schema.prisma node_modules/.package-lock.json
	npx prisma generate

build: node_modules/.prisma/client/index.js
	npm run build

migrate: check-env node_modules/.package-lock.json
	set -a && . $(ENV_FILE) && set +a && npx prisma migrate deploy

check-env:
	@test -r $(ENV_FILE) || { \
		echo "Missing $(ENV_FILE); set ENV_FILE=... or see the README" >&2; \
		exit 1; }
	@test "$$(loginctl show-user "$$(id -un)" -p Linger --value 2>/dev/null)" = yes \
		|| echo "warning: lingering is off, so the units stop when you log out;" \
			"run 'loginctl enable-linger' once" >&2
