# SPDX-License-Identifier: GPL-2.0-only
#
# ZTE ZXHN G7615V2 (China Unicom FTTR Wi-Fi 6 master gateway, HW V2.0, vid=77):
#  - ZX279133 (133s, dual Cortex-A53), 512 MiB DDR (dedicated 32 MiB Wi-Fi
#    WOE offload @ 0x93000000),
#    256 MiB SPI-NAND (16 MiB raw FIT kernel @ 0x01700000 + 216 MiB shared
#    dynamic UBI @ 0x02700000, preserving u-boot/others/parameter tags/wlan/
#    usercfg/preplugin and the top 1 MiB SPI-NAND BBT region read-only).
#  - 1x 2.5G RTL8226B/RTL8221B (C45 @ MDIO0 PHY1; alternate ZX279051 BOM uses
#    ethernet-phy-id0000.84b9) + 3x 1G + dual USB.
#  - Upstream adaptive XG-PON/GPON/XGS-PON/1G-EPON/10G-EPON interface on SoC
#    I2C0 pads (gpio0.7/0.8), with multi-BOSA calibration (1028B
#    bob_GN28L96_gpon.bin for GN28L97, plus UX336x/GN28L95/EEPROM auto-probe)
#    loaded automatically from "parameter tags" / "wlan" / "usercfg" by
#    zte-pon-calibrate.
#  - MediaTek MT7916 DBDC Wi-Fi 6 (dual PCIe HIF 0x7906 + 0x790a, 4 KiB JFFS2
#    0x7916 caldata in "wlan") via OpenWrt native mac80211/mt76 (kmod-mt7915e);
#    FTTR downstream mini-OLT and VoIP POTS are unadapted.

define Device/zte_g7615v2
  $(Device/zte-xgpon-onu-nand-ubi)
  DEVICE_VENDOR := ZTE
  DEVICE_MODEL := ZXHN G7615V2
  DEVICE_DTS := zx279133-zte-g7615v2
  DEVICE_DTS_CONFIG := config-1
  DEVICE_COMPAT_VERSION := 1.0
  DEVICE_COMPAT_MESSAGE := 256 MiB SPI-NAND single-system UBI layout (16 MiB kernel @ 0x01700000 + 216 MiB ubi @ 0x02700000)
  KERNEL_SIZE := 15360k
  # Pure FerroOS 6.1.5 Wi-Fi 6 + USB + ZX279201 FTTR mini-OLT stack (strip Wi-Fi 7 runtime only).
  DEVICE_PACKAGES := $(filter-out zte-wifi7-runtime,$(ZTE_ONU_COMMON_PACKAGES)) \
	kmod-zte-zx279201 \
	kmod-i2c-gpio \
	kmod-usb-ledtrig-usbport \
	kmod-mt7915e \
	kmod-mt7916-firmware \
	wpad-openssl \
	iw iwinfo \
	zte-wlan-caldata \
	zte-roam-runtime \
	uboot-envtools \
	$(G100_BUILTIN_PACKAGES)
  SUPPORTED_DEVICES := zte,g7615v2 zte,zxhn-g7615v2
endef
TARGET_DEVICES += zte_g7615v2
