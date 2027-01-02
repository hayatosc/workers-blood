import { evictDurableObject, reset } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import { afterEach, expect, it } from 'vitest'

afterEach(reset)

async function join(room: string, name: string) {
  const response = await exports.default.fetch(`https://example.com/rooms/${room}?name=${name}`, {
    headers: { upgrade: 'websocket' },
  })
  const socket = response.webSocket
  if (!socket) throw new Error(`No WebSocket: ${response.status}`)
  const heard: unknown[] = []
  socket.addEventListener('message', ({ data }) => heard.push(data))
  socket.accept()
  return { socket, heard }
}

const people = async (room: string) => {
  const response = await exports.default.fetch(`https://example.com/rooms/${room}`)
  const names: unknown = await response.json()
  return new Set(Array.isArray(names) ? names : [names])
}

it('passes each message to everyone else in the room, also after hibernation', async () => {
  const ada = await join('tea', 'Ada')
  const grace = await join('tea', 'Grace')
  const alan = await join('coffee', 'Alan')
  expect(await people('tea')).toEqual(new Set(['Ada', 'Grace']))

  ada.socket.send('hello')
  await expect.poll(() => grace.heard).toEqual(['Ada: hello'])
  await evictDurableObject(exports.Room.getByName('tea'))
  grace.socket.send('hi')
  await expect.poll(() => ada.heard).toEqual(['Grace: hi'])
  expect(alan.heard).toEqual([])

  ada.socket.close(1000)
  await expect.poll(() => grace.heard).toEqual(['Ada: hello', 'Ada left'])
  await expect.poll(() => people('tea')).toEqual(new Set(['Grace']))
})
