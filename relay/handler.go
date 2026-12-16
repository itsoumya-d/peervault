// Copyright (c) 2024-2026 Soumya Debnath. All Rights Reserved.
// Licensed under the Business Source License 1.1 (BSL 1.1).
// See LICENSE file for details. Production use requires a paid license.
// Contact: soumyadebnath1619@gmail.com

package main

import (
	"encoding/json"
	"log"
	"net/http"
	"sync"

	"github.com/gorilla/websocket"
)

var upgrader = websocket.Upgrader{
	ReadBufferSize:  1024,
	WriteBufferSize: 1024,
	CheckOrigin: func(r *http.Request) bool {
		return true // Allow all origins for now
	},
}

// wsConn is the subset of *websocket.Conn the relay uses. It lets tests
// substitute an in-memory connection.
type wsConn interface {
	ReadMessage() (messageType int, p []byte, err error)
	WriteJSON(v interface{}) error
	Close() error
}

type Client struct {
	conn        wsConn
	roomManager *RoomManager
	roomID      string
	isSender    bool

	// writeMu serializes writes to conn. Messages to a client are written by
	// its own goroutine (replies) and by its peer's goroutine (forwarded
	// signals), and gorilla/websocket allows only one concurrent writer.
	writeMu sync.Mutex
}

func serveWs(roomManager *RoomManager, w http.ResponseWriter, r *http.Request) {
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		log.Println(err)
		return
	}

	client := &Client{
		conn:        conn,
		roomManager: roomManager,
	}

	go client.readPump()
}

func (c *Client) readPump() {
	defer func() {
		c.conn.Close()
	}()

	for {
		_, message, err := c.conn.ReadMessage()
		if err != nil {
			if websocket.IsUnexpectedCloseError(err, websocket.CloseGoingAway, websocket.CloseAbnormalClosure) {
				log.Printf("error: %v", err)
			}
			break
		}

		var msg SignalingMessage
		if err := json.Unmarshal(message, &msg); err != nil {
			log.Printf("error unmarshaling message: %v", err)
			continue
		}

		c.handleMessage(msg)
	}
}

func (c *Client) handleMessage(msg SignalingMessage) {
	switch msg.Type {
	case "create_room":
		room := c.roomManager.CreateRoom(c)
		c.roomID = room.ID
		c.isSender = true
		c.sendJSON(SignalingMessage{
			Type:   "room_created",
			RoomID: room.ID,
		})
	case "join_room":
		success := c.roomManager.JoinRoom(msg.RoomID, c)
		if success {
			c.roomID = msg.RoomID
			c.isSender = false
			if sender := c.roomManager.Peer(msg.RoomID, false); sender != nil {
				sender.sendJSON(SignalingMessage{
					Type: "peer_joined",
				})
			}
		} else {
			c.sendJSON(SignalingMessage{
				Type: "error",
				Payload: map[string]interface{}{
					"message": "Room not found or full",
				},
			})
		}
	case "signal":
		if target := c.roomManager.Peer(c.roomID, c.isSender); target != nil {
			target.sendJSON(SignalingMessage{
				Type:    "signal",
				Payload: msg.Payload,
			})
		}
	}
}

func (c *Client) sendJSON(msg SignalingMessage) {
	c.writeMu.Lock()
	err := c.conn.WriteJSON(msg)
	c.writeMu.Unlock()
	if err != nil {
		log.Printf("error writing message: %v", err)
	}
}
