// Copyright 2008-2018 Yolo Technologies, Inc. All Rights Reserved. https://www.comblockengine.com

#ifndef KBE_CLIENT_OBJECT_H
#define KBE_CLIENT_OBJECT_H

#include "tcp_packet_receiver_ex.h"
#include "tcp_packet_sender_ex.h"
#include "kcp_packet_receiver_ex.h"
#include "kcp_packet_sender_ex.h"
#include "client_lib/entity.h"
#include "client_lib/clientobjectbase.h"
#include "network/encryption_filter.h"
#include "pyscript/pyobject_pointer.h"

namespace KBEngine { 

/*
*/

class ClientObject : public ClientObjectBase
{
	/**
		Subclass this to fill in some Python operations in the derived class
	*/
	INSTANCE_SCRIPT_HREADER(ClientObject, ClientObjectBase)	

public:
	enum C_ERROR
	{
		C_ERROR_NONE = 0,
		C_ERROR_INIT_NETWORK_FAILED = 1,
		C_ERROR_CREATE_FAILED = 2,
		C_ERROR_LOGIN_FAILED = 3,
		C_ERROR_LOGIN_BASEAPP_FAILED = 4,
	};

	enum C_STATE
	{
		C_STATE_INIT = 0,
		C_STATE_CREATE = 1,
		C_STATE_LOGIN = 2,
		C_STATE_LOGIN_BASEAPP_CREATE = 3,
		C_STATE_LOGIN_BASEAPP = 4,
		C_STATE_PLAY = 5,
		C_STATE_DESTROYED = 6,
	};

	ClientObject(std::string name, Network::NetworkInterface& ninterface);
	virtual ~ClientObject();
	
	virtual void finalise();
	virtual void reset(void);

	void clearStates(void);

	bool initCreate();
	bool initLoginBaseapp();

	void gameTick();

	ClientObject::C_ERROR lasterror() { return error_; }

	bool isDestroyed() { return state_ == C_STATE_DESTROYED; }
	void destroy() { state_ = C_STATE_DESTROYED; }

	virtual void onHelloCB_(Network::Channel* pChannel, const std::string& verInfo,
		const std::string& scriptVerInfo, const std::string& protocolMD5, 
		const std::string& entityDefMD5, COMPONENT_TYPE componentType);

	/** Network interface
		Account creation success and failure callbacks
	   @failedcode: failure return code NETWORK_ERR_SRV_NO_READY: server not ready,
									NETWORK_ERR_ACCOUNT_CREATE: creation failed (already exists),
									NETWORK_SUCCESS: account created successfully

									SERVER_ERROR_CODE failedcode;
		@binary extra data: uint32 length + bytearray
	*/
	virtual void onCreateAccountResult(Network::Channel * pChannel, MemoryStream& s);

	/** Network interface
	   Login failure callback
	   @failedcode: failure return code NETWORK_ERR_SRV_NO_READY: server not ready,
									NETWORK_ERR_SRV_OVERLOAD: server overloaded,
									NETWORK_ERR_NAME_PASSWORD: incorrect username or password
	*/
	virtual void onLoginFailed(Network::Channel * pChannel, MemoryStream& s);

	/** Network interface
	   Login succeeded
	   @ip: server IP address
	   @port: server port
	*/
	virtual void onLoginSuccessfully(Network::Channel * pChannel, MemoryStream& s);

	virtual void onLoginBaseappFailed(Network::Channel * pChannel, SERVER_ERROR_CODE failedcode);

	virtual void onLogin(Network::Bundle* pBundle);

protected:
	C_ERROR error_;
	C_STATE state_;
	Network::BlowfishFilter* pBlowfishFilter_;

	Network::TCPPacketSenderEx* pTCPPacketSenderEx_;
	Network::TCPPacketReceiverEx* pTCPPacketReceiverEx_;

	Network::KCPPacketSenderEx* pKCPPacketSenderEx_;
	Network::KCPPacketReceiverEx* pKCPPacketReceiverEx_;
};


}

#endif // KBE_CLIENT_OBJECT_H
