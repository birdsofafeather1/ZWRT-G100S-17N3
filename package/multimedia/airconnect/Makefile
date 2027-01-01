# SPDX-License-Identifier: GPL-2.0-only

include $(TOPDIR)/rules.mk

PKG_NAME:=airconnect
PKG_VERSION:=1.12.8
PKG_RELEASE:=1

PKG_SOURCE:=AirConnect-$(PKG_VERSION)-src.tar.xz
PKG_SOURCE_URL:=https://github.com/sbwml/airconnect-src/releases/download/$(PKG_VERSION)/
PKG_HASH:=df5acc6844da0da459748e160825a244ad2fbe4378b4af230e10adad1d581fe3
PKG_BUILD_DIR:=$(BUILD_DIR)/AirConnect-$(PKG_VERSION)

PKG_LICENSE:=MIT
PKG_LICENSE_FILES:=LICENSE
PKG_MAINTAINER:=FerroOS

PKG_BUILD_PARALLEL:=1

include $(INCLUDE_DIR)/package.mk

define Package/airconnect
  SECTION:=multimedia
  CATEGORY:=Multimedia
  TITLE:=AirPlay bridge for UPnP/Sonos and Chromecast players
  URL:=https://github.com/philippe44/AirConnect
  DEPENDS:=+libpthread +librt +libopenssl +zlib +libupnp +libflac +shine +jansson
endef

define Package/airconnect/description
  AirConnect adds AirPlay capability to UPnP/DLNA/Sonos (airupnp) and
  Chromecast (aircast) audio players on the local LAN.
  Disabled by default; enable on demand via FerroOS Web UI or UCI.
endef

define Package/airconnect/conffiles
/etc/config/airconnect
/etc/airconnect/
endef

TARGET_CFLAGS += \
	-D_GNU_SOURCE \
	-Wno-error=incompatible-pointer-types \
	-Wno-error=int-conversion \
	-Wno-deprecated-declarations \
	-Wno-format-truncation \
	-Wno-stringop-truncation \
	-I$(STAGING_DIR)/usr/include/upnp \
	-I$(STAGING_DIR)/usr/include/shine \
	-I$(STAGING_DIR)/usr/include

TARGET_LDFLAGS += \
	-L$(STAGING_DIR)/usr/lib

define Build/Compile
	$(MAKE) -C $(PKG_BUILD_DIR) \
		CC="$(TARGET_CC)" \
		CFLAGS="$(TARGET_CFLAGS)" \
		LDFLAGS="$(TARGET_LDFLAGS)" \
		all
endef

define Package/airconnect/install
	$(INSTALL_DIR) $(1)/usr/bin
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/bin/airupnp $(1)/usr/bin/airupnp
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/bin/aircast $(1)/usr/bin/aircast

	$(INSTALL_DIR) $(1)/etc/config
	$(INSTALL_CONF) ./files/airconnect.config $(1)/etc/config/airconnect

	$(INSTALL_DIR) $(1)/etc/init.d
	$(INSTALL_BIN) ./files/airconnect.init $(1)/etc/init.d/airconnect

	$(INSTALL_DIR) $(1)/etc/airconnect
endef

$(eval $(call BuildPackage,airconnect))
