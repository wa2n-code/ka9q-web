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

ka9q-web: ka9q-web.o hfdl.o ftx.o ws.o $(KA9Q_RADIO_OBJS)
	$(CC) -pthread -o $@ $^ -lbsd -lz -lm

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
	@printf '#define GIT_HASH "%s"\n' "$$(git rev-parse HEAD 2>/dev/null | $(esc))" >> $@
	@printf '#define GIT_TIME "%s"\n' "$$(git show -s --format=%ci 2>/dev/null | $(esc))" >> $@
	@printf '#define GIT_BRANCH "%s"\n' "$$(git log --pretty=format:%d -n 1 2>/dev/null | $(esc))" >> $@
	@printf '#define GIT_SUMMARY "%s"\n' "$$(git log -1 --format=%s 2>/dev/null | $(esc))" >> $@
	@printf '#define GIT_VERSION "%s"\n' "$$(git describe --always --dirty --tags 2>/dev/null | $(esc))" >> $@
	@printf '#define GIT_REMOTE_URL "%s"\n' "$$(git remote get-url origin 2>/dev/null | $(esc))" >> $@
	@printf '#define GIT_COMMIT_INDEX "%s"\n' '$(GIT_COMMIT_INDEX)' >> $@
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
	@test ! -d "$(DESTDIR)$(pkgdatadir)/html" || rmdir -- "$(DESTDIR)$(pkgdatadir)/html"
	@test ! -d "$(DESTDIR)$(pkgdatadir)" || rmdir -- "$(DESTDIR)$(pkgdatadir)"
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
	-rm -f ka9q-web *.o *.d html/version.json config_paths.h ka9q-web@.service nginx-ka9q-web.conf

.PHONY: clean all install uninstall install-config
