import * as net from "node:net"
import * as os from "node:os"
import * as vscode from "vscode"
import { ShowMessageType } from "@shared/proto/host/window"
import { HostProvider } from "@/hosts/host-provider"
import { AmebaRemoteServer, RemotePortInfo } from "@/shared/amebaInfo"
import { EventEmitter } from "events"
import { v4 as uuidv4 } from "uuid"

export type ServerConfigs = AmebaRemoteServer[]

export type TcpMessage =
	| { type: "com_ports_update"; ports: string[] }
	| { type: "list_com_ports" }
	| { type: "query_version" }
	| { type: "report_version"; version: string }
	| { type: "start_openocd"; cfg: string; id: string }
	| { type: "stop_openocd"; cfg: string; id: string }
	| { type: "terminate"; message: string }
	| { type: "validate"; password: string }
	| { type: "command_response"; success: boolean; message?: string; id?: string }

function getLocalIpAddresses(): Set<string> {
	const networkInterfaces = os.networkInterfaces()
	const allAddresses = Object.values(networkInterfaces).flat()

	const ipv4Addresses = allAddresses
		.filter((details) => details && details.family === "IPv4" && !details.internal)
		.map((details) => details!.address)

	// 也包含本地回環地址，以防萬一
	ipv4Addresses.push("127.0.0.1")
	return new Set(ipv4Addresses)
}

export class AmebaRemoteSerialPort {
	private servers: ServerConfigs = []
	// [修改] 所有 Map 的鍵都改為 string (host)
	private tcpClients: Map<string, net.Socket> = new Map()
	private isConnected: Map<string, boolean> = new Map()
	private isAuthenticated: Map<string, boolean> = new Map()
	private remotePorts: Map<string, RemotePortInfo[]> = new Map()
	private reconnectIntervals: Map<string, NodeJS.Timeout> = new Map()
	private passwordErrorNotified: Map<string, boolean> = new Map()
	private onPortsChanged: () => void
	private eventBus = new EventEmitter()
	private authRequest: boolean = false
	private remoteServiceVersion: string | undefined
	private heartbeatMissedCount: Map<string, number> = new Map()
	private readonly MAX_MISSED_HEARTBEATS = 3

	// [修改] 簡化構造函數
	constructor(onPortsChanged: () => void) {
		this.onPortsChanged = onPortsChanged
	}

	// [新增] 這是現在與外部溝通的主要方式
	public updateServerList(newServers: ServerConfigs): void {
		const localIps = getLocalIpAddresses()
		const newValidServers = newServers.filter((server) => {
			const isLocal = localIps.has(server.host)
			console.log(`[amebaRemote-DEBUG] -> Checking server "${server.name}" (${server.host}). Is local? ${isLocal}`)
			if (isLocal) {
				console.log(`[amebaRemote] Ignoring server "${server.name}" (${server.host}) because it is a local IP.`)
			}
			return !isLocal
		})

		const newServerHosts = new Set(newValidServers.map((s) => s.host))
		const oldServerHosts = new Set(this.servers.map((s) => s.host))

		// 找出被刪除的伺服器並清理資源
		for (const host of oldServerHosts) {
			if (!newServerHosts.has(host)) {
				this.cleanupServerConnection(host)
			}
		}

		// 更新內部伺服器列表
		this.servers = newValidServers

		// 為新增或已存在的伺服器初始化或確認連線
		for (const server of this.servers) {
			if (!oldServerHosts.has(server.host)) {
				this.initTcpClient(server)
			}
		}

		// 在列表更新後，立即觸發一次端口合併通知
		this.onPortsChanged()
	}

	private initTcpClient(server: AmebaRemoteServer): void {
		if (this.tcpClients.has(server.host)) {
			return
		} // 避免重複初始化

		const client = new net.Socket()
		client.setKeepAlive(true, 30000)
		this.tcpClients.set(server.host, client)
		this.isConnected.set(server.host, false)
		this.passwordErrorNotified.set(server.host, false)

		client.on("connect", () => {
			this.isConnected.set(server.host, true)
			console.log(`[amebaRemote] Connected to ${server.name} (${server.host}:${server.port})`)

			const existingTimer = this.reconnectIntervals.get(server.host)
			if (existingTimer) {
				clearInterval(existingTimer)
				this.reconnectIntervals.delete(server.host)
			}

			//this.passwordErrorNotified.set(server.host, false)

			if (server.pw) {
				console.log(`[amebaRemote] Server "${server.name}" requires authentication. Sending password...`)
				const authMessage: TcpMessage = { type: "validate", password: server.pw }
				client.write(JSON.stringify(authMessage) + "\n", "utf-8")
				this.authRequest = true
			} else {
				console.log(`[amebaRemote] Server "${server.name}" does not require authentication.`)
				this.isAuthenticated.set(server.host, true)
				this.requestRemoteVersion(server.host)
			}
		})

		let buffer = ""
		client.on("data", (data) => {
			buffer += data.toString("utf-8")
			let boundary = buffer.indexOf("\n")

			while (boundary !== -1) {
				const messageStr = buffer.substring(0, boundary).trim()
				buffer = buffer.substring(boundary + 1)

				if (messageStr) {
					try {
						this.handleServerMessage(server, messageStr)
					} catch (e) {
						console.error(`[amebaRemote] Error handling message: ${e}`)
					}
				}
				boundary = buffer.indexOf("\n")
			}
		})

		client.on("close", () => {
			if (this.tcpClients.get(server.host)) {
				this.isConnected.set(server.host, false)
				this.isAuthenticated.set(server.host, false)
				console.log(`[amebaRemote] Disconnected from ${server.name}`)
				// 清空該伺服器的端口列表並通知更新
				if (this.remotePorts.get(server.host)?.length) {
					this.remotePorts.set(server.host, [])
				}
				this.startReconnectTimer(server)
			}
			this.heartbeatMissedCount.delete(server.host)
			this.onPortsChanged()
		})

		client.on("error", (_err) => {
			// 連線錯誤會觸發 'close' 事件，這裡只記錄日誌即可
			console.log(`[amebaRemote] error from ${server.name}`)
		})

		this.connectToServer(server)

		this.startReconnectTimer(server)
	}

	private connectToServer(server: AmebaRemoteServer): void {
		const client = this.tcpClients.get(server.host)
		if (!client || this.isConnected.get(server.host) || client.connecting) {
			return
		}
		client.connect(server.port, server.host)
	}

	private startReconnectTimer(server: AmebaRemoteServer): void {
		if (this.reconnectIntervals.has(server.host)) {
			return
		}

		const timer = setInterval(() => this.connectToServer(server), 5000)
		this.reconnectIntervals.set(server.host, timer)
	}

	// [修改] 參數從 serverId 改為 host
	private cleanupServerConnection(host: string): void {
		const timer = this.reconnectIntervals.get(host)
		if (timer) {
			clearInterval(timer)
			this.reconnectIntervals.delete(host)
		}
		this.tcpClients.get(host)?.destroy()
		this.tcpClients.delete(host)
		this.isConnected.delete(host)
		this.isAuthenticated.delete(host)
		this.remotePorts.delete(host)
		this.passwordErrorNotified.delete(host)
		console.log(`[amebaRemote] Cleaned up connection for server: ${host}`)
	}

	public dispose(): void {
		for (const host of this.tcpClients.keys()) {
			this.cleanupServerConnection(host)
		}
		console.log("[amebaRemote] All remote connections disposed.")
	}

	public getRemoteServiceVersion(): string | undefined {
		return this.remoteServiceVersion
	}

	public getAllRemotePorts(): RemotePortInfo[] {
		return Array.from(this.remotePorts.values()).flat()
	}

	public requestAllRemotePorts(): void {
		for (const host of this.tcpClients.keys()) {
			if (this.isConnected.get(host)) {
				this.requestRemotePorts(host)
			}
		}
	}

	private handleServerMessage(server: AmebaRemoteServer, messageStr: string): void {
		if (!messageStr) return
		try {
			const message = JSON.parse(messageStr) as TcpMessage

			switch (message.type) {
				case "command_response":
					if (this.authRequest) {
						this.authRequest = false
						if (message.success) {
							console.log(`[amebaRemote] Authentication successful for ${server.name}.`)
							this.isAuthenticated.set(server.host, true)
							this.passwordErrorNotified.set(server.host, false)
							this.requestRemoteVersion(server.host)
						} else {
							console.error(
								`[amebaRemote] Authentication failed for ${server.name}. Reason: ${message.message || "Unknown"}`,
							)

							// 檢查是否為密碼不匹配，且尚未提示過使用者
							if (message.message === "Password is mis-matched" && !this.passwordErrorNotified.get(server.host)) {
								// 設定旗標，防止重複提示
								this.passwordErrorNotified.set(server.host, true)

								// 透過 HostProvider 顯示一個非強制性的錯誤訊息
								HostProvider.window.showMessage({
									type: ShowMessageType.WARNING,
									message: `Incorrect Password for remote server "${server.name}" (${server.host}) . Please check your settings.`,
								})
							} else if (
								message.message === "Password should be validated first" &&
								!this.passwordErrorNotified.get(server.host)
							) {
								// 設定旗標，防止重複提示
								this.passwordErrorNotified.set(server.host, true)

								// 透過 HostProvider 顯示一個非強制性的錯誤訊息
								HostProvider.window.showMessage({
									type: ShowMessageType.WARNING,
									message: `Need Password for remote server "${server.name}" (${server.host}). Please check your settings.`,
								})
							}
							this.tcpClients.get(server.host)?.destroy()
						}
					} else {
						if ("id" in message && message.id) {
							this.eventBus.emit(message.id, message)
						}
						if (message.success) {
							console.log(`[amebaRemote] command success for ${server.name}.`)
						} else {
							console.error(
								`[amebaRemote] command failed for ${server.name}. Reason: ${message.message || "Unknown"}`,
							)
							if (message.message?.includes("Unknown command type: query_version")) {
								console.error(`[amebaRemote] remote service not support query_version`)
							}
						}
					}
					break

				case "com_ports_update":
					// 只有在已認證的情況下才處理端口更新
					if (this.isAuthenticated.get(server.host)) {
						const newRemotePorts: RemotePortInfo[] = message.ports.map((port) => {
							if (this.remoteServiceVersion) {
								const fullPath = `R:/${server.host}/${port[0]}`
								const newPort = port[1].replace(/^(.*)\s+\((COM\d+)\)$/, "$2 ($1)")
								const displayName = `R:/${server.host}/${newPort}`
								return {
									path: fullPath,
									// [簡化] displayName 永遠儲存完整路徑，把顯示邏輯交給上層處理
									displayName: displayName,
									host: server.host,
									serverName: server.name,
									pw: server.pw,
								}
							} else {
								const fullPath = `R:/${server.host}/${port}`
								return {
									path: fullPath,
									// [簡化] displayName 永遠儲存完整路徑，把顯示邏輯交給上層處理
									displayName: fullPath,
									host: server.host,
									serverName: server.name,
									pw: server.pw,
								}
							}
						})

						const currentPorts = this.remotePorts.get(server.host) || []
						if (JSON.stringify(newRemotePorts) !== JSON.stringify(currentPorts)) {
							this.remotePorts.set(server.host, newRemotePorts)
							this.onPortsChanged()
						}
						if (this.heartbeatMissedCount.has(server.host)) {
							// 只要有数据回来，就说明连接健康，清零
							this.heartbeatMissedCount.set(server.host, 0)
						}
					}
					break
				case "report_version":
					if (this.isAuthenticated.get(server.host)) {
						this.remoteServiceVersion = message.version
						console.log(`[amebaRemote] Update remote service version: ${this.remoteServiceVersion}.`)
						this.onPortsChanged()
						this.requestRemotePorts(server.host)
					}
					break
				case "terminate":
					vscode.commands.executeCommand("myDebug.doTerminate", message.message, server.host).then(
						() => {
							console.log("[amebaRemote] Send to doTerminate success")
						},
						(err) => {
							console.error(`[amebaRemote] Send to doTerminate failed: ${err}`)
						},
					)
			}
		} catch (err) {
			console.error(`[amebaRemote] Invalid message from ${server.name}:`, messageStr, err)
		}
	}

	public requestRemotePorts(host: string): void {
		const client = this.tcpClients.get(host)
		if (!client || !this.isConnected.get(host) || !client.writable) {
			return
		}
		const missedCount = this.heartbeatMissedCount.get(host) || 0

		if (missedCount >= this.MAX_MISSED_HEARTBEATS) {
			console.error(`[amebaRemote] Host ${host} timed out ${missedCount} times. Disconnecting forcibly.`)
			client.destroy()
			this.heartbeatMissedCount.delete(host)
			return
		}

		this.heartbeatMissedCount.set(host, missedCount + 1)
		try {
			client.write(JSON.stringify({ type: "list_com_ports" } as TcpMessage) + "\n", "utf-8", (err) => {
				if (err) {
					console.error(`[amebaRemote] Async write failed for ${host}:`, err.message)
					client.destroy()
				}
			})
		} catch (err) {
			console.error(`[amebaRemote] Sync write failed for ${host}:`, err.message)
			client.destroy()
		}
	}

	public requestRemoteVersion(host: string): void {
		const client = this.tcpClients.get(host)
		if (!client || !this.isConnected.get(host)) {
			return
		}
		const queryMessage: TcpMessage = { type: "query_version" }
		client.write(JSON.stringify(queryMessage) + "\n", "utf-8")
	}

	public requestWithReply(host: string, message: TcpMessage, timeoutMs: number = 1000): Promise<TcpMessage> {
		return new Promise((resolve, reject) => {
			let timer: NodeJS.Timeout
			const client = this.tcpClients.get(host)

			// 1. 基础检查
			if (!client || !this.isConnected.get(host)) {
				return reject(new Error(`not connect to: ${host}`))
			}

			const reqId = (message as any).id

			// 3. 定义清理函数：移除监听器、清除定时器
			const cleanup = () => {
				clearTimeout(timer)
				this.eventBus.removeAllListeners(reqId)
			}
			// 2. 设置超时处理
			timer = setTimeout(() => {
				cleanup()
				reject(new Error(`Request Timeout: not receive start_openocd response in ${timeoutMs}ms`))
			}, timeoutMs)
			// 3. 监听回复 (只监听一次 once)
			// 当 handleServerMessage 解析到对应的 id 时，会触发这个事件
			this.eventBus.once(reqId, (responseMsg: TcpMessage) => {
				cleanup()
				resolve(responseMsg)
			})

			try {
				client.write(JSON.stringify(message) + "\n", "utf-8")
			} catch (err) {
				cleanup()
				reject(err)
			}
		})
	}

	public async requestOpenOcd(msg_type: string, host: string, cfg: string): Promise<boolean> {
		const reqId = uuidv4()
		const queryMessage: TcpMessage = {
			type: msg_type as "start_openocd" | "stop_openocd",
			cfg: cfg,
			id: reqId,
		}

		try {
			const response = await this.requestWithReply(host, queryMessage, 5000)

			if (response.type === "command_response") {
				if (response.success) {
					console.log(`[amebaRemote] ${msg_type} success.`)
					return true
				} else {
					const errMsg = response.message || "Unknown"
					console.error(`[amebaRemote] ${msg_type} failed. Reason: ${errMsg}`)
					return false
				}
			}
		} catch (error) {
			console.error(`[amebaRemote] ${msg_type} failed:`, error.message)
		}
		return false
	}

	public isRemotePort(portPath: string): boolean {
		return portPath.startsWith("R:/")
	}
}
