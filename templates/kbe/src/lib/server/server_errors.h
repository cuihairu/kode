// Copyright 2008-2018 Yolo Technologies, Inc. All Rights Reserved. https://www.comblockengine.com

#ifndef KBE_SERVER_ERRORS_H
#define KBE_SERVER_ERRORS_H

#include "common/common.h"

namespace KBEngine {

/**
	Server error codes, mainly used for responses sent back to the client.
*/

typedef uint16 SERVER_ERROR_CODE;										// Error code category.


#define SERVER_SUCCESS										0			// Success.
#define SERVER_ERR_SRV_NO_READY								1			// Server is not ready.
#define SERVER_ERR_SRV_OVERLOAD								2			// Server is overloaded.
#define SERVER_ERR_ILLEGAL_LOGIN							3			// Illegal login.
#define SERVER_ERR_NAME_PASSWORD							4			// Incorrect username or password.
#define SERVER_ERR_NAME										5			// Incorrect username.
#define SERVER_ERR_PASSWORD									6			// Incorrect password.
#define SERVER_ERR_ACCOUNT_CREATE_FAILED					7			// Failed to create the account.
#define SERVER_ERR_BUSY										8			// Operation too busy (e.g. repeatedly creating an account N times while the server's previous request is still in flight).
#define SERVER_ERR_ACCOUNT_LOGIN_ANOTHER					9			// This account is logged in elsewhere.
#define SERVER_ERR_ACCOUNT_IS_ONLINE						10			// You are already logged in; the server rejects a second login.
#define SERVER_ERR_PROXY_DESTROYED							11			// The proxy associated with the client has already been destroyed on the server.
#define SERVER_ERR_ENTITYDEFS_NOT_MATCH						12			// entityDefs do not match.
#define SERVER_ERR_IN_SHUTTINGDOWN							13			// Server is shutting down
#define SERVER_ERR_NAME_MAIL								14			// Invalid email address.
#define SERVER_ERR_ACCOUNT_LOCK								15			// Account is frozen.
#define SERVER_ERR_ACCOUNT_DEADLINE							16			// Account has expired.
#define SERVER_ERR_ACCOUNT_NOT_ACTIVATED					17			// Account is not activated.
#define SERVER_ERR_VERSION_NOT_MATCH						18			// Version mismatch with the server.
#define SERVER_ERR_OP_FAILED								19			// Operation failed.
#define SERVER_ERR_SRV_STARTING								20			// Server is starting up.
#define SERVER_ERR_ACCOUNT_REGISTER_NOT_AVAILABLE			21			// Account registration is not available.
#define SERVER_ERR_CANNOT_USE_MAIL							22			// This email address cannot be used.
#define SERVER_ERR_NOT_FOUND_ACCOUNT						23			// This account cannot be found.
#define SERVER_ERR_DB										24			// Database error (check the dbmgr log and the DB).
#define SERVER_ERR_USER1									25			// User-defined error code 1
#define SERVER_ERR_USER2									26			// User-defined error code 2
#define SERVER_ERR_USER3									27			// User-defined error code 3
#define SERVER_ERR_USER4									28			// User-defined error code 4
#define SERVER_ERR_USER5									29			// User-defined error code 5
#define SERVER_ERR_USER6									30			// User-defined error code 6
#define SERVER_ERR_USER7									31			// User-defined error code 7
#define SERVER_ERR_USER8									32			// User-defined error code 8
#define SERVER_ERR_USER9									33			// User-defined error code 9
#define SERVER_ERR_USER10									34			// User-defined error code 10
#define SERVER_ERR_LOCAL_PROCESSING							35			// Local handling: the matter is not handled by a third party but by the KBE server itself
#define SERVER_ERR_ACCOUNT_RESET_PASSWORD_NOT_AVAILABLE		36			// Password reset is not available.
#define SERVER_ERR_ACCOUNT_LOGIN_ANOTHER_SERVER				37			// This account is logged in on another server
#define SERVER_ERR_MAX										38          // Keep this entry last among all errors; it is not itself an error marker, it only indicates the total number of error definitions

const char SERVER_ERR_STR[][256] = {
	"SERVER_SUCCESS",
	"SERVER_ERR_SRV_NO_READY",
	"SERVER_ERR_SRV_OVERLOAD",
	"SERVER_ERR_ILLEGAL_LOGIN",
	"SERVER_ERR_NAME_PASSWORD",
	"SERVER_ERR_NAME",
	"SERVER_ERR_PASSWORD",
	"SERVER_ERR_ACCOUNT_CREATE_FAILED",
	"SERVER_ERR_BUSY",
	"SERVER_ERR_ACCOUNT_LOGIN_ANOTHER",
	"SERVER_ERR_ACCOUNT_IS_ONLINE",
	"SERVER_ERR_PROXY_DESTROYED",
	"SERVER_ERR_ENTITYDEFS_NOT_MATCH",
	"SERVER_ERR_IN_SHUTTINGDOWN",
	"SERVER_ERR_NAME_MAIL",
	"SERVER_ERR_ACCOUNT_LOCK",
	"SERVER_ERR_ACCOUNT_DEADLINE",
	"SERVER_ERR_ACCOUNT_NOT_ACTIVATED",
	"SERVER_ERR_VERSION_NOT_MATCH",
	"SERVER_ERR_OP_FAILED",
	"SERVER_ERR_SRV_STARTING",
	"SERVER_ERR_ACCOUNT_REGISTER_NOT_AVAILABLE",
	"SERVER_ERR_CANNOT_USE_MAIL",
	"SERVER_ERR_NOT_FOUND_ACCOUNT",
	"SERVER_ERR_DB",
	"SERVER_ERR_USER1",
	"SERVER_ERR_USER2",
	"SERVER_ERR_USER3",
	"SERVER_ERR_USER4",
	"SERVER_ERR_USER5",
	"SERVER_ERR_USER6",
	"SERVER_ERR_USER7",
	"SERVER_ERR_USER8",
	"SERVER_ERR_USER9",
	"SERVER_ERR_USER10",
	"SERVER_ERR_LOCAL_PROCESSING",
	"SERVER_ERR_ACCOUNT_RESET_PASSWORD_NOT_AVAILABLE",
	"SERVER_ERR_ACCOUNT_LOGIN_ANOTHER_SERVER"
};

}

#endif // KBE_SERVER_ERRORS_H
