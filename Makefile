prefix      ?= /usr/local
sysconfdir  ?= /etc
exec_prefix ?= $(prefix)
sbindir	    ?= $(exec_prefix)/sbin
datadir     ?= $(prefix)/share
pkgdatadir  ?= $(datadir)/ka9q-web
confdir     ?= $(sysconfdir)/radio
systemdunitdir ?= /etc/systemd/system

# for production
DOPTS=-DNDEBUG=1 -O3

# for debugging
#DOPTS=-g

COPTS=-march=native -std=gnu11 -pthread -Wall -funsafe-math-optimizations -D_GNU_SOURCE=1

KA9QOBJS = misc.o multicast.o rtp.o status.o decode_status.o
INCLUDES=

CFLAGS=$(DOPTS) $(COPTS)
GIT_COMMIT := $(shell git rev-parse --short HEAD 2>/dev/null || printf "unknown")
GIT_COMMIT_INDEX := $(shell git rev-list --count HEAD 2>/dev/null || printf "unknown")
CPPFLAGS=$(INCLUDES) -DHAVE_ZLIB=1 -DRESOURCES_BASE_DIR=$(pkgdatadir) -DPKGDATADIR=\"$(pkgdatadir)\" -DGIT_COMMIT=\"$(GIT_COMMIT)\" -DGIT_COMMIT_INDEX=\"$(GIT_COMMIT_INDEX)\"

KA9Q_RADIO_OBJS=$(KA9QOBJS)
SERVICEFILES=ka9q-web@.service ka9q-web.socket

WEBSERVER_VERSION := $(shell sed -n 's/^const char \*webserver_version = "\([^"]*\)";/\1/p' ka9q-web.c | head -n 1)

all: ka9q-web html/version.json $(SERVICEFILES) nginx-ka9q-web.conf

WITH_FREEDV ?= 1
FREEDV_BUILD_DIR ?= $(CURDIR)/.freedv-build
FREEDV_MODE = $(FREEDV_BUILD_DIR)/mode
ifeq ($(WITH_FREEDV),1)
FREEDV_OBJS = freedv-rx.o freedv/decoder.o
FREEDV_DEPS = $(FREEDV_BUILD_DIR)/built
FREEDV_LIBS = $(FREEDV_BUILD_DIR)/librade_internal.a $(FREEDV_BUILD_DIR)/libopus.a -lsamplerate
FREEDV_CPPFLAGS = -DHAVE_FREEDV -I"$(FREEDV_BUILD_DIR)/include"
endif
ifeq ($(WITH_FREEDV),0)
FREEDV_OBJS = freedv-unavailable.o
endif

ka9q-web: ka9q-web.o hfdl.o ws.o $(KA9Q_RADIO_OBJS) $(FREEDV_OBJS) $(FREEDV_DEPS) $(FREEDV_MODE)
	$(CC) -pthread -o $@ $(filter %.o,$^) -lbsd -lz $(FREEDV_LIBS) -lm

$(FREEDV_MODE): force-freedv-mode
	@mkdir -p "$(FREEDV_BUILD_DIR)"
	@grep -Fxq '$(WITH_FREEDV)' "$@" 2>/dev/null || printf '%s\n' '$(WITH_FREEDV)' > "$@"

$(FREEDV_BUILD_DIR)/built: freedv/build-rade.sh
	sh $< "$(FREEDV_BUILD_DIR)" "$(CC)"
	touch "$@"

freedv-rx.o freedv/decoder.o: CPPFLAGS += $(FREEDV_CPPFLAGS)
freedv-rx.o freedv/decoder.o: $(FREEDV_DEPS)
freedv-rx.o: freedv-rx.h freedv/decoder.h rtp.h
freedv/decoder.o: freedv/decoder.h
freedv-unavailable.o: freedv-rx.c freedv-rx.h
	$(CC) $(CPPFLAGS) $(CFLAGS) -c -o $@ $<

.PHONY: force-freedv-mode

html/version.json: ka9q-web.c Makefile
	@printf '{"Version":"%s (%s)"}\n' '$(WEBSERVER_VERSION)' '$(GIT_COMMIT_INDEX)' > $@

# Generate config paths header (copied from ka9q-web1 Makefile)
esc = sed 's/\\/\\\\/g; s/"/\\"/g'
config_paths.h: Makefile
	echo "make $@"
	@printf '#ifndef _CONFIG_PATHS_H\n' > $@
	@printf '#define _CONFIG_PATHS_H 1\n' >> $@
	@printf '#define CONFDIR "%s"\n' '$(confdir)' >> $@
	@printf '#define PKGDATADIR "%s"\n' '$(pkgdatadir)' >> $@
	@printf '#define GIT_HASH "%s"\n' "$$(git rev-parse HEAD | $(esc))" >> $@
	@printf '#define GIT_TIME "%s"\n' "$$(git show -s --format=%ci | $(esc))" >> $@
	@printf '#define GIT_BRANCH "%s"\n' "$$(git log --pretty=format:%d -n 1 | $(esc))" >> $@
	@printf '#define GIT_SUMMARY "%s"\n' "$$(git log -1 --format=%s | $(esc))" >> $@
	@printf '#define GIT_VERSION "%s"\n' "$$(git describe --always --dirty --tags | $(esc))" >> $@
	@printf '#define GIT_REMOTE_URL "%s"\n' "$$(git remote get-url origin  | $(esc))" >> $@
	@printf '#define GIT_COMMIT_INDEX "%s"\n' "$$(git rev-list --count HEAD | $(esc))" >> $@
	@printf '#endif\n' >> $@

%.o: %.c config_paths.h
	$(CC) $(CPPFLAGS) $(CFLAGS) -c -o $@ $<

%.service: %.service.in
	sed -e 's|@sbindir@|$(sbindir)|g' -e 's|@confdir@|$(confdir)|g' $< > $@

%.conf: %.conf.in
	sed -e 's|@datadir@|$(datadir)|g' $< > $@

install: ka9q-web html/version.json $(SERVICEFILES) nginx-ka9q-web.conf
	install -d -m 0755 $(DESTDIR)$(sbindir)
	install -m 0755 ka9q-web $(DESTDIR)$(sbindir)
	install -d -m 0755 $(DESTDIR)$(pkgdatadir) $(DESTDIR)$(pkgdatadir)/html
	install -m 644 -D html/* -t $(DESTDIR)$(pkgdatadir)/html/
ifeq ($(WITH_FREEDV),1)
	install -d -m 0755 $(DESTDIR)$(pkgdatadir)/licenses
	install -m 0644 "$(FREEDV_BUILD_DIR)/licenses/"* -t $(DESTDIR)$(pkgdatadir)/licenses/
endif
	install -d -m 0755 $(DESTDIR)$(systemdunitdir)
	install -m 0644 $(SERVICEFILES) $(DESTDIR)$(systemdunitdir)
	install -d -m 0755 $(DESTDIR)$(sysconfdir)/nginx/sites-available $(DESTDIR)$(sysconfdir)/nginx/sites-enabled
	install -m 0644 nginx-ka9q-web.conf $(DESTDIR)$(sysconfdir)/nginx/sites-available/nginx-ka9q-web.conf
	ln -sf ../sites-available/nginx-ka9q-web.conf $(DESTDIR)$(sysconfdir)/nginx/sites-enabled/nginx-ka9q-web.conf
	if [ -z "$(DESTDIR)" ] && command -v systemctl > /dev/null; then \
		systemctl daemon-reload; \
		nginx -t; \
		if systemctl is-active --quiet nginx.service; then \
			systemctl reload nginx.service; \
		fi; \
	fi

uninstall:
	rm -f -- "$(DESTDIR)$(sbindir)/ka9q-web"
	rm -f -- "$(DESTDIR)$(pkgdatadir)/html"/*
	rm -f -- "$(DESTDIR)$(pkgdatadir)/licenses/RADE-C-LICENSE" "$(DESTDIR)$(pkgdatadir)/licenses/Opus-COPYING"
	@test ! -d "$(DESTDIR)$(pkgdatadir)/html" || rmdir -- "$(DESTDIR)$(pkgdatadir)/html"
	@test ! -d "$(DESTDIR)$(pkgdatadir)/licenses" || rmdir --ignore-fail-on-non-empty -- "$(DESTDIR)$(pkgdatadir)/licenses"
	@test ! -d "$(DESTDIR)$(pkgdatadir)" || rmdir --ignore-fail-on-non-empty -- "$(DESTDIR)$(pkgdatadir)"
	if [ -z "$(DESTDIR)" ] && command -v systemctl > /dev/null; then \
		systemctl disable --now 'ka9q-web.socket'; \
	fi
	rm -f $(addprefix $(DESTDIR)$(systemdunitdir)/,$(SERVICEFILES))
	rm -f $(DESTDIR)$(sysconfdir)/nginx/sites-enabled/nginx-ka9q-web.conf
	rm -f $(DESTDIR)$(sysconfdir)/nginx/sites-available/nginx-ka9q-web.conf
	if [ -z "$(DESTDIR)" ] && command -v systemctl > /dev/null; then \
		systemctl daemon-reload; \
		nginx -t; \
	fi

install-config:
	install -b -m 644 config/* $(DESTDIR)$(confdir)

clean:
	-rm -f ka9q-web *.o *.d freedv/*.o html/version.json config_paths.h ka9q-web@.service nginx-ka9q-web.conf

.PHONY: clean all install uninstall install-config
