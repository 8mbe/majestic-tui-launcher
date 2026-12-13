#define _GNU_SOURCE
#include <X11/Xatom.h>
#include <X11/Xlib.h>
#include <dlfcn.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

typedef Bool (*fn_XCheckIfEvent)(Display *, XEvent *, Bool (*)(Display *, XEvent *, XPointer), XPointer);
typedef int (*fn_XConvertSelection)(Display *, Atom, Atom, Atom, Window, Time);
typedef Bool (*fn_XCheckTypedWindowEvent)(Display *, Window, int, XEvent *);
typedef Status (*fn_XSendEvent)(Display *, Window, Bool, long, XEvent *);
typedef int (*fn_XChangeProperty)(Display *, Window, Atom, Atom, int, int, const unsigned char *, int);
typedef int (*fn_XGetWindowProperty)(Display *, Window, Atom, long, long, Bool, Atom, Atom *, int *, unsigned long *, unsigned long *, unsigned char **);
typedef Atom (*fn_XInternAtom)(Display *, const char *, Bool);
typedef int (*fn_XFlush)(Display *);
typedef int (*fn_XFree)(void *);
typedef int (*fn_XDeleteProperty)(Display *, Window, Atom);

static fn_XCheckIfEvent real_XCheckIfEvent;
static fn_XConvertSelection real_XConvertSelection;
static fn_XCheckTypedWindowEvent real_XCheckTypedWindowEvent;
static fn_XSendEvent real_XSendEvent;
static fn_XChangeProperty real_XChangeProperty;
static fn_XGetWindowProperty real_XGetWindowProperty;
static fn_XInternAtom real_XInternAtom;
static fn_XFlush real_XFlush;
static fn_XFree real_XFree;
static fn_XDeleteProperty real_XDeleteProperty;

static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;

static Display *g_atom_dpy;
static Atom g_xdnd_enter;
static Atom g_xdnd_position;
static Atom g_xdnd_status;
static Atom g_xdnd_leave;
static Atom g_xdnd_drop;
static Atom g_xdnd_finished;
static Atom g_xdnd_selection;
static Atom g_xdnd_type_list;
static Atom g_uri_list;
static Atom g_incr;
static Atom g_drop_prop;

static int g_has_uri_list;
static int g_deferred_mode;
static int g_replaying;
static int g_suppress_status;
static int g_has_last_pos;
static Window g_source_win;
static Window g_target_win;
static XEvent g_enter_ev;
static XEvent g_last_pos_ev;

static struct {
    int active;
    Display *dpy;
    Window requestor;
    Atom target;
    Atom prop;
    uint64_t start_ms;
} g_enter_req;

static struct {
    int ready;
    Window requestor;
    Atom target;
    Atom prop;
} g_synth_notify;

static unsigned char *g_staged_uri;
static size_t g_staged_len;

#define SYNTH_QUEUE_CAP 8
static XEvent g_synth_queue[SYNTH_QUEUE_CAP];
static int g_synth_count;

static uint64_t now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000ULL + (uint64_t)ts.tv_nsec / 1000000ULL;
}

static void resolve_syms(void) {
    if (real_XCheckIfEvent) return;
    real_XCheckIfEvent = (fn_XCheckIfEvent)dlsym(RTLD_NEXT, "XCheckIfEvent");
    real_XConvertSelection = (fn_XConvertSelection)dlsym(RTLD_NEXT, "XConvertSelection");
    real_XCheckTypedWindowEvent = (fn_XCheckTypedWindowEvent)dlsym(RTLD_NEXT, "XCheckTypedWindowEvent");
    real_XSendEvent = (fn_XSendEvent)dlsym(RTLD_NEXT, "XSendEvent");
    real_XChangeProperty = (fn_XChangeProperty)dlsym(RTLD_NEXT, "XChangeProperty");
    real_XGetWindowProperty = (fn_XGetWindowProperty)dlsym(RTLD_NEXT, "XGetWindowProperty");
    real_XInternAtom = (fn_XInternAtom)dlsym(RTLD_NEXT, "XInternAtom");
    real_XFlush = (fn_XFlush)dlsym(RTLD_NEXT, "XFlush");
    real_XFree = (fn_XFree)dlsym(RTLD_NEXT, "XFree");
    real_XDeleteProperty = (fn_XDeleteProperty)dlsym(RTLD_NEXT, "XDeleteProperty");
}

static void ensure_atoms(Display *dpy) {
    if (!dpy || !real_XInternAtom) return;
    if (g_atom_dpy == dpy && g_xdnd_enter != None) return;
    g_xdnd_enter = real_XInternAtom(dpy, "XdndEnter", False);
    g_xdnd_position = real_XInternAtom(dpy, "XdndPosition", False);
    g_xdnd_status = real_XInternAtom(dpy, "XdndStatus", False);
    g_xdnd_leave = real_XInternAtom(dpy, "XdndLeave", False);
    g_xdnd_drop = real_XInternAtom(dpy, "XdndDrop", False);
    g_xdnd_finished = real_XInternAtom(dpy, "XdndFinished", False);
    g_xdnd_selection = real_XInternAtom(dpy, "XdndSelection", False);
    g_xdnd_type_list = real_XInternAtom(dpy, "XdndTypeList", False);
    g_uri_list = real_XInternAtom(dpy, "text/uri-list", False);
    g_incr = real_XInternAtom(dpy, "INCR", False);
    g_drop_prop = real_XInternAtom(dpy, "_OPENIV_XDND_DROP", False);
    g_atom_dpy = dpy;
}

static unsigned char *normalize_crlf(const unsigned char *src, size_t len, size_t *out_len) {
    size_t extra = 0;
    for (size_t i = 0; i < len; i++) {
        if (src[i] == '\n' && (i == 0 || src[i - 1] != '\r')) extra++;
    }
    unsigned char *buf = (unsigned char *)malloc(len + extra + 2);
    if (!buf) return NULL;
    size_t j = 0;
    for (size_t i = 0; i < len; i++) {
        if (src[i] == '\n' && (i == 0 || src[i - 1] != '\r')) buf[j++] = '\r';
        buf[j++] = src[i];
    }
    if (j > 0 && buf[j - 1] != '\n') {
        buf[j++] = '\r';
        buf[j++] = '\n';
    }
    *out_len = j;
    return buf;
}

static int check_enter_has_uri_list(Display *dpy, const XClientMessageEvent *cm) {
    Window src = (Window)cm->data.l[0];
    if (cm->data.l[1] & 1L) {
        Atom actual_type = None;
        int actual_format = 0;
        unsigned long nitems = 0, bytes_after = 0;
        unsigned char *prop = NULL;
        if (real_XGetWindowProperty &&
            real_XGetWindowProperty(dpy, src, g_xdnd_type_list, 0, 1024, False, XA_ATOM,
                                    &actual_type, &actual_format, &nitems, &bytes_after, &prop) == Success &&
            prop) {
            int found = 0;
            if (actual_format == 32) {
                Atom *atoms = (Atom *)prop;
                for (unsigned long i = 0; i < nitems; i++) {
                    if (atoms[i] == g_uri_list) { found = 1; break; }
                }
            }
            if (real_XFree) real_XFree(prop);
            return found;
        }
        return 0;
    }
    for (int i = 2; i <= 4; i++) {
        if ((Atom)cm->data.l[i] == g_uri_list) return 1;
    }
    return 0;
}

static void write_placeholder_uri(Display *dpy, Window w, Atom prop, Atom target) {
    static const unsigned char placeholder[] = "file:///dev/null\r\n";
    if (real_XChangeProperty) {
        real_XChangeProperty(dpy, w, prop, target, 8, PropModeReplace, placeholder, (int)(sizeof(placeholder) - 1));
    }
}

static unsigned char *fetch_drop_uri_list(Display *dpy, Window win, Time drop_time, size_t *out_len) {
    *out_len = 0;
    if (!real_XConvertSelection || !real_XCheckTypedWindowEvent || !real_XGetWindowProperty) return NULL;

    /* Drain any stale SelectionNotify events before requesting the drop payload. */
    XEvent stale;
    while (real_XCheckTypedWindowEvent(dpy, win, SelectionNotify, &stale)) {}

    if (real_XDeleteProperty) real_XDeleteProperty(dpy, win, g_drop_prop);
    real_XConvertSelection(dpy, g_xdnd_selection, g_uri_list, g_drop_prop, win, drop_time);
    if (real_XFlush) real_XFlush(dpy);

    uint64_t start = now_ms();
    int got_prop = 0;
    while (now_ms() - start < 1500) {
        XEvent sn;
        if (real_XCheckTypedWindowEvent(dpy, win, SelectionNotify, &sn)) {
            if (sn.xselection.selection != g_xdnd_selection) continue;
            if (sn.xselection.property == g_drop_prop) {
                got_prop = 1;
                break;
            }
            if (sn.xselection.property == None) {
                if (drop_time != CurrentTime && sn.xselection.time != drop_time && (now_ms() - start < 200)) {
                    continue;
                }
                break;
            }
        }
        usleep(5000);
    }
    if (!got_prop) return NULL;

    Atom actual_type = None;
    int actual_format = 0;
    unsigned long nitems = 0, bytes_after = 0;
    unsigned char *data = NULL;
    if (real_XGetWindowProperty(dpy, win, g_drop_prop, 0, 1024 * 1024, True, AnyPropertyType,
                                &actual_type, &actual_format, &nitems, &bytes_after, &data) != Success || !data) {
        return NULL;
    }

    if (actual_type == g_incr) {
        if (real_XFree) real_XFree(data);
        return NULL;
    }

    size_t raw_len = (actual_format == 8) ? (size_t)nitems : 0;
    unsigned char *normalized = raw_len > 0 ? normalize_crlf(data, raw_len, out_len) : NULL;
    if (real_XFree) real_XFree(data);
    return normalized;
}

static void queue_push(const XEvent *ev) {
    if (g_synth_count < SYNTH_QUEUE_CAP) {
        g_synth_queue[g_synth_count++] = *ev;
    }
}

static int queue_pop_matching(Display *dpy, XEvent *out, Bool (*pred)(Display *, XEvent *, XPointer), XPointer arg) {
    for (int i = 0; i < g_synth_count; i++) {
        XEvent candidate = g_synth_queue[i];
        if (!pred || pred(dpy, &candidate, arg)) {
            *out = candidate;
            for (int j = i + 1; j < g_synth_count; j++) g_synth_queue[j - 1] = g_synth_queue[j];
            g_synth_count--;
            return 1;
        }
    }
    return 0;
}

int XConvertSelection(Display *dpy, Atom selection, Atom target, Atom property, Window requestor, Time time) {
    resolve_syms();
    ensure_atoms(dpy);

    pthread_mutex_lock(&g_lock);
    if (g_replaying && selection == g_xdnd_selection && target == g_uri_list && g_staged_uri && g_staged_len > 0) {
        unsigned char *copy = (unsigned char *)malloc(g_staged_len);
        size_t len = g_staged_len;
        if (copy) memcpy(copy, g_staged_uri, len);
        g_synth_notify.ready = 1;
        g_synth_notify.requestor = requestor;
        g_synth_notify.target = target;
        g_synth_notify.prop = property;
        pthread_mutex_unlock(&g_lock);
        if (copy && real_XChangeProperty) {
            real_XChangeProperty(dpy, requestor, property, target, 8, PropModeReplace, copy, (int)len);
        }
        free(copy);
        return 1;
    }

    if (!g_replaying && selection == g_xdnd_selection && target == g_uri_list && g_has_uri_list) {
        g_enter_req.active = 1;
        g_enter_req.dpy = dpy;
        g_enter_req.requestor = requestor;
        g_enter_req.target = target;
        g_enter_req.prop = property;
        g_enter_req.start_ms = now_ms();
    }
    pthread_mutex_unlock(&g_lock);

    return real_XConvertSelection(dpy, selection, target, property, requestor, time);
}

Bool XCheckTypedWindowEvent(Display *dpy, Window w, int event_type, XEvent *event_return) {
    resolve_syms();
    ensure_atoms(dpy);

    if (event_type == SelectionNotify) {
        pthread_mutex_lock(&g_lock);
        if (g_synth_notify.ready && w == g_synth_notify.requestor) {
            memset(event_return, 0, sizeof(*event_return));
            event_return->xselection.type = SelectionNotify;
            event_return->xselection.display = dpy;
            event_return->xselection.requestor = w;
            event_return->xselection.selection = g_xdnd_selection;
            event_return->xselection.target = g_synth_notify.target;
            event_return->xselection.property = g_synth_notify.prop;
            event_return->xselection.time = CurrentTime;
            g_synth_notify.ready = 0;
            pthread_mutex_unlock(&g_lock);
            return True;
        }
        pthread_mutex_unlock(&g_lock);
    }

    Bool res = real_XCheckTypedWindowEvent(dpy, w, event_type, event_return);

    if (event_type != SelectionNotify) return res;

    pthread_mutex_lock(&g_lock);
    if (res) {
        if (g_enter_req.active && w == g_enter_req.requestor && event_return->xselection.selection == g_xdnd_selection) {
            Atom prop = g_enter_req.prop;
            Atom target = g_enter_req.target;
            g_enter_req.active = 0;
            if (event_return->xselection.property == None && g_has_uri_list && target == g_uri_list) {
                g_deferred_mode = 1;
                pthread_mutex_unlock(&g_lock);
                write_placeholder_uri(dpy, w, prop, target);
                event_return->xselection.property = prop;
                return True;
            }
            if (event_return->xselection.property != None && target == g_uri_list) {
                Atom ret_prop = event_return->xselection.property;
                pthread_mutex_unlock(&g_lock);
                /* Normalize bare LF to CRLF for X11 sources too. */
                Atom actual_type = None;
                int actual_format = 0;
                unsigned long nitems = 0, bytes_after = 0;
                unsigned char *data = NULL;
                if (real_XGetWindowProperty &&
                    real_XGetWindowProperty(dpy, w, ret_prop, 0, 1024 * 1024, False, AnyPropertyType,
                                            &actual_type, &actual_format, &nitems, &bytes_after, &data) == Success &&
                    data) {
                    if (actual_format == 8 && nitems > 0) {
                        size_t norm_len = 0;
                        unsigned char *norm = normalize_crlf(data, (size_t)nitems, &norm_len);
                        if (norm) {
                            if (norm_len != (size_t)nitems || memcmp(norm, data, norm_len) != 0) {
                                real_XChangeProperty(dpy, w, ret_prop, actual_type, 8, PropModeReplace, norm, (int)norm_len);
                            }
                            free(norm);
                        }
                    }
                    if (real_XFree) real_XFree(data);
                }
                return True;
            }
            pthread_mutex_unlock(&g_lock);
            return True;
        }
        pthread_mutex_unlock(&g_lock);
        return True;
    }

    if (g_enter_req.active && w == g_enter_req.requestor && g_has_uri_list &&
        g_enter_req.target == g_uri_list && (now_ms() - g_enter_req.start_ms >= 80)) {
        Atom prop = g_enter_req.prop;
        Atom target = g_enter_req.target;
        g_enter_req.active = 0;
        g_deferred_mode = 1;
        pthread_mutex_unlock(&g_lock);
        write_placeholder_uri(dpy, w, prop, target);
        memset(event_return, 0, sizeof(*event_return));
        event_return->xselection.type = SelectionNotify;
        event_return->xselection.display = dpy;
        event_return->xselection.requestor = w;
        event_return->xselection.selection = g_xdnd_selection;
        event_return->xselection.target = target;
        event_return->xselection.property = prop;
        event_return->xselection.time = CurrentTime;
        return True;
    }
    pthread_mutex_unlock(&g_lock);
    return False;
}

Bool XCheckIfEvent(Display *dpy, XEvent *event_return, Bool (*predicate)(Display *, XEvent *, XPointer), XPointer arg) {
    resolve_syms();
    ensure_atoms(dpy);

    pthread_mutex_lock(&g_lock);
    int has_queued = g_synth_count > 0;
    if (has_queued) {
        /* Copy queue items out before invoking predicate without holding mutex? Predicate is pure filter_event. */
        if (queue_pop_matching(dpy, event_return, predicate, arg)) {
            pthread_mutex_unlock(&g_lock);
            return True;
        }
    }
    pthread_mutex_unlock(&g_lock);

    Bool res = real_XCheckIfEvent(dpy, event_return, predicate, arg);
    if (!res || event_return->type != ClientMessage) return res;

    Atom mtype = event_return->xclient.message_type;
    if (mtype == g_xdnd_enter) {
        int has_uri = check_enter_has_uri_list(dpy, &event_return->xclient);
        pthread_mutex_lock(&g_lock);
        g_has_uri_list = has_uri;
        g_deferred_mode = 0;
        g_replaying = 0;
        g_suppress_status = 0;
        g_has_last_pos = 0;
        g_enter_req.active = 0;
        g_source_win = (Window)event_return->xclient.data.l[0];
        g_target_win = event_return->xclient.window;
        g_enter_ev = *event_return;
        pthread_mutex_unlock(&g_lock);
        if (has_uri) {
            /* Keep only text/uri-list so Wine does not stall probing unrelated MIME types. */
            event_return->xclient.data.l[1] &= ~1L;
            event_return->xclient.data.l[2] = (long)g_uri_list;
            event_return->xclient.data.l[3] = 0;
            event_return->xclient.data.l[4] = 0;
        }
        return True;
    }

    if (mtype == g_xdnd_position) {
        pthread_mutex_lock(&g_lock);
        g_last_pos_ev = *event_return;
        g_has_last_pos = 1;
        pthread_mutex_unlock(&g_lock);
        return True;
    }

    if (mtype == g_xdnd_leave) {
        pthread_mutex_lock(&g_lock);
        g_has_uri_list = 0;
        g_deferred_mode = 0;
        g_replaying = 0;
        g_suppress_status = 0;
        g_has_last_pos = 0;
        g_enter_req.active = 0;
        pthread_mutex_unlock(&g_lock);
        return True;
    }

    if (mtype == g_xdnd_drop) {
        pthread_mutex_lock(&g_lock);
        int deferred = g_deferred_mode;
        int has_pos = g_has_last_pos;
        XEvent saved_enter = g_enter_ev;
        XEvent saved_pos = g_last_pos_ev;
        Window src_win = g_source_win;
        Window dst_win = event_return->xclient.window;
        g_deferred_mode = 0;
        g_enter_req.active = 0;
        pthread_mutex_unlock(&g_lock);

        if (!deferred) return True;

        Time drop_time = (Time)event_return->xclient.data.l[2];
        size_t uri_len = 0;
        unsigned char *uri_data = fetch_drop_uri_list(dpy, dst_win, drop_time, &uri_len);
        if (!uri_data || uri_len == 0) {
            free(uri_data);
            return True;
        }

        XEvent leave_ev;
        memset(&leave_ev, 0, sizeof(leave_ev));
        leave_ev.xclient.type = ClientMessage;
        leave_ev.xclient.display = dpy;
        leave_ev.xclient.window = dst_win;
        leave_ev.xclient.message_type = g_xdnd_leave;
        leave_ev.xclient.format = 32;
        leave_ev.xclient.data.l[0] = (long)src_win;

        XEvent enter_ev = saved_enter;
        enter_ev.xclient.window = dst_win;
        enter_ev.xclient.data.l[1] = (5L << 24);
        enter_ev.xclient.data.l[2] = (long)g_uri_list;
        enter_ev.xclient.data.l[3] = 0;
        enter_ev.xclient.data.l[4] = 0;

        XEvent drop_ev = *event_return;

        pthread_mutex_lock(&g_lock);
        free(g_staged_uri);
        g_staged_uri = uri_data;
        g_staged_len = uri_len;
        g_replaying = 1;
        g_suppress_status = 1;
        g_synth_count = 0;
        queue_push(&leave_ev);
        queue_push(&enter_ev);
        if (has_pos) queue_push(&saved_pos);
        queue_push(&drop_ev);
        int popped = queue_pop_matching(dpy, event_return, predicate, arg);
        pthread_mutex_unlock(&g_lock);
        return popped ? True : False;
    }

    return True;
}

Status XSendEvent(Display *dpy, Window w, Bool propagate, long event_mask, XEvent *event_send) {
    resolve_syms();
    ensure_atoms(dpy);

    if (event_send && event_send->type == ClientMessage) {
        pthread_mutex_lock(&g_lock);
        if (g_suppress_status && event_send->xclient.message_type == g_xdnd_status) {
            pthread_mutex_unlock(&g_lock);
            return 1;
        }
        if (event_send->xclient.message_type == g_xdnd_finished) {
            g_suppress_status = 0;
            g_replaying = 0;
        }
        pthread_mutex_unlock(&g_lock);
    }

    return real_XSendEvent(dpy, w, propagate, event_mask, event_send);
}
