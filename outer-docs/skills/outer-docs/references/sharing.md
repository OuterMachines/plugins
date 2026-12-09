# Sharing and membership

Use authorized API operations for invitations, membership changes and Folder
member access. Discover the operations and describe their current contracts
before invoking them. Read the current owner, membership and pending invitations
to distinguish an invitation from an already accepted membership.

Account and Space configuration files do not grant membership or transfer
ownership. A generated shared Folder line can be
attached only within the person's existing access. Its owner retains control
of membership, and revocation affects subsequent authorization checks.

Before sending an invitation or changing access, establish the exact recipient,
object and requested access from the user's intent. Obtain any runtime-required
approval and retain its receipt. Verify the resulting invitation or membership
state. Report an unaccepted invitation as pending; do not claim the recipient
has joined or that a successful config edit shared the object.
