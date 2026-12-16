package main

import (
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// fakeConn is an in-memory wsConn. Like gorilla/websocket, it does not allow
// concurrent writers: it records any overlap between two WriteJSON calls.
type fakeConn struct {
	active     int32
	overlapped int32
	writes     int32
}

func (f *fakeConn) ReadMessage() (int, []byte, error) { return 0, nil, errors.New("closed") }
func (f *fakeConn) Close() error                      { return nil }

func (f *fakeConn) WriteJSON(v interface{}) error {
	if atomic.AddInt32(&f.active, 1) != 1 {
		atomic.StoreInt32(&f.overlapped, 1)
	}
	time.Sleep(50 * time.Microsecond) // widen the window a concurrent writer would hit
	atomic.AddInt32(&f.active, -1)
	atomic.AddInt32(&f.writes, 1)
	return nil
}

func newTestClient(rm *RoomManager) (*Client, *fakeConn) {
	conn := &fakeConn{}
	return &Client{conn: conn, roomManager: rm}, conn
}

// pairedRoom returns a sender and receiver already joined to one room.
func pairedRoom(t *testing.T) (*Client, *fakeConn, *Client, *fakeConn) {
	t.Helper()
	rm := NewRoomManager()
	sender, senderConn := newTestClient(rm)
	receiver, receiverConn := newTestClient(rm)
	sender.handleMessage(SignalingMessage{Type: "create_room"})
	receiver.handleMessage(SignalingMessage{Type: "join_room", RoomID: sender.roomID})
	if receiver.roomID != sender.roomID {
		t.Fatalf("receiver did not join room %q", sender.roomID)
	}
	return sender, senderConn, receiver, receiverConn
}

func TestSignalIsForwardedToPeer(t *testing.T) {
	sender, senderConn, receiver, receiverConn := pairedRoom(t)
	before := atomic.LoadInt32(&receiverConn.writes)
	sender.handleMessage(SignalingMessage{Type: "signal", Payload: "offer"})
	if got := atomic.LoadInt32(&receiverConn.writes) - before; got != 1 {
		t.Fatalf("receiver got %d writes, want 1", got)
	}
	before = atomic.LoadInt32(&senderConn.writes)
	receiver.handleMessage(SignalingMessage{Type: "signal", Payload: "answer"})
	if got := atomic.LoadInt32(&senderConn.writes) - before; got != 1 {
		t.Fatalf("sender got %d writes, want 1", got)
	}
}

func TestJoinFullRoomIsRejected(t *testing.T) {
	sender, _, _, _ := pairedRoom(t)
	third, thirdConn := newTestClient(sender.roomManager)
	third.handleMessage(SignalingMessage{Type: "join_room", RoomID: sender.roomID})
	if third.roomID != "" {
		t.Fatal("third client joined a full room")
	}
	if atomic.LoadInt32(&thirdConn.writes) != 1 {
		t.Fatal("third client did not receive an error message")
	}
}

// Writes to one connection come from its own goroutine (replies) and from the
// peer's goroutine (forwarded signals). gorilla/websocket supports only one
// concurrent writer, so the relay must serialize them.
func TestWritesToOneConnectionAreSerialized(t *testing.T) {
	sender, senderConn, receiver, _ := pairedRoom(t)
	const n = 200
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		for i := 0; i < n; i++ {
			receiver.handleMessage(SignalingMessage{Type: "signal", Payload: i})
		}
	}()
	go func() {
		defer wg.Done()
		for i := 0; i < n; i++ {
			sender.sendJSON(SignalingMessage{Type: "room_created", RoomID: sender.roomID})
		}
	}()
	wg.Wait()
	if atomic.LoadInt32(&senderConn.overlapped) != 0 {
		t.Fatal("concurrent WriteJSON calls on one connection")
	}
}

// A sender signalling while the receiver joins must not read room.Receiver
// without the room lock. Run with -race to detect a regression.
func TestSignalDuringJoinHasNoDataRace(t *testing.T) {
	rm := NewRoomManager()
	sender, _ := newTestClient(rm)
	receiver, _ := newTestClient(rm)
	sender.handleMessage(SignalingMessage{Type: "create_room"})

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		for i := 0; i < 200; i++ {
			sender.handleMessage(SignalingMessage{Type: "signal", Payload: i})
		}
	}()
	go func() {
		defer wg.Done()
		receiver.handleMessage(SignalingMessage{Type: "join_room", RoomID: sender.roomID})
	}()
	wg.Wait()
	if receiver.roomID != sender.roomID {
		t.Fatal("receiver did not join")
	}
}
