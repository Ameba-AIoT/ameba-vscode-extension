import * as path from "node:path"
import { AmebaPortInfo, AmebaRemoteServer } from "@/shared/amebaInfo"
import { AmebaLocalSerialPort } from "./amebaLocalSerialPort"
import { AmebaRemoteSerialPort } from "./amebaRemoteSerialPort"

export type PortChangeCallback = (ports: AmebaPortInfo[], remoteServiceVer: string | undefined, isFirst: boolean) => void

export class AmebaSerialPort {
	private localManager: AmebaLocalSerialPort
	private remoteManager: AmebaRemoteSerialPort
	private onPortsChanged: PortChangeCallback
	private isFirstCheck: boolean = true

	// [修改] 簡化構造函數
	constructor(onPortsChanged: PortChangeCallback, interval: number = 2000) {
		this.onPortsChanged = onPortsChanged

		this.localManager = new AmebaLocalSerialPort(() => {
			this.mergeAndNotifyPorts()
		}, interval)

		this.remoteManager = new AmebaRemoteSerialPort(() => {
			this.mergeAndNotifyPorts()
		})
	}

	public dispose(): void {
		this.localManager.dispose()
		this.remoteManager.dispose()
	}

	// [修改] 更新方法簽名以接收新的 AmebaRemoteServer 類型
	public updateServerList(servers: AmebaRemoteServer[]): void {
		this.remoteManager.updateServerList(servers)
	}

	public async forceCheckForPortChanges(): Promise<void> {
		await this.localManager.forceCheckForPortChanges()
		this.remoteManager.requestAllRemotePorts()
	}

	public async requestOpenOcd(msg_type: string, host: string, cfg: string): Promise<boolean> {
		const result = await this.remoteManager.requestOpenOcd(msg_type, host, cfg)
		return result
	}

	private mergeAndNotifyPorts(): void {
		const localPorts: AmebaPortInfo[] = this.localManager.getCurrentPorts().map((port) => ({
			...port,
			isRemote: false,
			serverName: "Local",
			host: "local",
		}))

		const rawRemotePorts = this.remoteManager.getAllRemotePorts()
		const remoteServiceVersion = this.remoteManager.getRemoteServiceVersion()

		// [變更] Start: 核心修改邏輯
		// 1. 找出所有活躍的遠端伺服器主機名稱
		const uniqueRemoteHosts = new Set(rawRemotePorts.map((p) => p.host))

		// 2. 判斷當前是否處於「單一遠端伺服器」模式
		const isSingleRemoteServerMode = uniqueRemoteHosts.size === 1

		// 3. 根據模式，動態計算最終的 displayName
		const remotePorts: AmebaPortInfo[] = rawRemotePorts.map((port) => {
			// 使用 path.basename 從 'R:/1.2.3.4/COM3' 中提取 'COM3'
			const portNameDisplayOnly = path.basename(port.displayName)
			const portNameOnly = path.basename(port.path)

			return {
				...port,
				isRemote: true,
				// 如果是單一伺服器模式，顯示簡化名稱；否則，顯示完整路徑作為名稱
				displayName: isSingleRemoteServerMode ? `R:/${portNameDisplayOnly}` : port.displayName,
				path: isSingleRemoteServerMode ? `R:/${portNameOnly}` : port.path,
			}
		})
		// [變更] End: 核心修改邏輯

		const allPortsMap = new Map<string, AmebaPortInfo>()
		;[...localPorts, ...remotePorts].forEach((port) => {
			allPortsMap.set(port.path, port)
		})

		const allPorts = Array.from(allPortsMap.values())
		this.onPortsChanged(allPorts, remoteServiceVersion, this.isFirstCheck)
		if (this.isFirstCheck) {
			this.isFirstCheck = false
		}
	}

	// [移除] 不再需要 isRemotePort 和其他伺服器管理代理方法
}
